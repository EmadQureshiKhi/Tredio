import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { type Address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { pdas, ticketMessage, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { clientIp, rateLimit } from "../api/rate-limit";
import { base58Decode, isSolanaAddress } from "../api/solana-auth";
import type { Sql } from "../db";
import { type PuzzleChallenge, type PuzzleSolution, type SignupPuzzle } from "./puzzle";

/** How long a ticket stands: enough for a sign-up that waits on a wallet prompt. */
export const ACTIVATION_TICKET_TTL_SEC = 600;

/** The owner of a new account: a wallet address, or a passkey's 33-byte compressed P-256 key (hex). */
export type Owner = { wallet: string } | { passkey: string };

export interface ActivationTicket {
  /** The trading account the ticket opens. */
  account: string;
  /** The account's address seed (hex): the wallet's 32 bytes, or SHA-256 of the passkey. */
  ownerSeed: string;
  expiresAt: number;
  /** Ed25519 signature (base64) over the program's ticket message. */
  signature: string;
  /** The ticket signer's address, which the config names. */
  signer: string;
}

/**
 * Activation tickets. The sponsor pays the rent of a new trading account and the fees of its
 * first transactions, and fresh wallets and passkeys cost nothing to make, so the program opens a
 * sponsored account only with a ticket this API signed for that owner. A ticket goes to an owner
 * whose account does not exist yet, and only while the caller's network and everyone together are
 * within the sign-up caps. They are counted in Postgres, so a restart does not reset them. Asking
 * again for the same account (a sign-up retried after a network failure) renews its ticket
 * without counting twice. Anyone who pays their own rent needs no ticket.
 *
 * With a sign-up puzzle (`puzzle.ts`), a new ticket also needs a solved challenge for that account,
 * whose work rises with what the caller's network opened in the last hour.
 */

export interface TicketLimits {
  perIpPerHour: number;
  perIpPerDay: number;
  perHour: number;
  perDay: number;
}

/** A wider block (an IPv6 /48) may open this many times a single network's caps. */
export const BLOCK_FACTOR = 3;

/**
 * The wider block a client key belongs to: an IPv6 /64 key (`rateKey`'s "aaaa:bbbb:cccc:dddd::/64")
 * to its /48 prefix "aaaa:bbbb:cccc:"; null for IPv4, where one address is already the network.
 */
export function blockOf(ip: string): string | null {
  const m = ip.match(/^([0-9a-f]{4}:[0-9a-f]{4}:[0-9a-f]{4}:)[0-9a-f]{4}::\/64$/);
  return m ? m[1]! : null;
}

export class TicketError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 428 | 429 | 503,
    /** For a 428: a fresh challenge, so the app can solve again without another request. */
    readonly challenge?: PuzzleChallenge,
  ) {
    super(message);
  }
}

/** What the tickets need from the chain: whether an account exists. */
export interface AccountLookup {
  exists(account: string): Promise<boolean>;
}

/** A keypair file's 64-byte JSON array, or a base58 secret, to the 32-byte Ed25519 seed. */
export function ed25519Seed(secret: string): Uint8Array {
  const raw = secret.trim().startsWith("[") ? Uint8Array.from(JSON.parse(secret) as number[]) : base58Decode(secret.trim());
  if (raw.length !== 64 && raw.length !== 32) throw new Error("an Ed25519 secret key is 32 or 64 bytes");
  return raw.slice(0, 32);
}

/** The address seed and trading account of an owner. */
export async function accountOf(owner: Owner): Promise<{ seed: Uint8Array; account: Address }> {
  if ("wallet" in owner) {
    if (!isSolanaAddress(owner.wallet)) throw new TicketError("not a wallet address", 400);
    return { seed: Uint8Array.from(getAddressEncoder().encode(owner.wallet)), account: await pdas.walletAccount(owner.wallet) };
  }
  const key = Buffer.from(owner.passkey, "hex");
  if (key.length !== 33 || (key[0] !== 2 && key[0] !== 3)) throw new TicketError("a passkey is a 33-byte compressed P-256 key", 400);
  return { seed: sha256(key), account: await pdas.passkeyAccount(key) };
}

/** Expired tickets read on chain at most this often, and this many at a time, when everyone's cap is reached. */
const SETTLE_EVERY_MS = 60_000;
const SETTLE_BATCH = 200;
const SETTLE_CONCURRENCY = 8;

export class ActivationTickets {
  private readonly seed: Uint8Array;
  private queue: Promise<unknown> = Promise.resolve();
  private settledAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly sql: Sql,
    private readonly chain: AccountLookup,
    secretKey: string,
    private readonly limits: TicketLimits,
    private readonly now: () => number = Date.now,
    /** Builds the sign-up puzzle from the ticket key's seed; none asks for no work. */
    puzzle?: (seed: Uint8Array) => SignupPuzzle,
  ) {
    this.seed = ed25519Seed(secretKey);
    this.puzzle = puzzle?.(this.seed) ?? null;
  }

  readonly puzzle: SignupPuzzle | null;

  /** The ticket signer's address, which the program's config must name. */
  get address(): string {
    return getAddressDecoder().decode(ed25519.getPublicKey(this.seed));
  }

  /**
   * A sign-up puzzle for `owner`'s new account, sized for the caller's network; refused up front
   * when that network or everyone together is at a sign-up cap, so nobody solves for nothing.
   */
  async challenge(owner: Owner, ip: string): Promise<PuzzleChallenge> {
    if (!this.puzzle?.enabled) throw new TicketError("the sign-up puzzle is off", 404);
    const { account } = await accountOf(owner);
    const n = await this.loadSettled(ip);
    this.checkCaps(n);
    return this.puzzle.issue(account, this.bitsFor(n));
  }

  /** A ticket for `owner`, asked for from client address `ip`. One at a time, so concurrent requests cannot pass a cap together. */
  issue(owner: Owner, ip: string, solution?: PuzzleSolution): Promise<ActivationTicket> {
    const run = this.queue.then(() => this.issueNow(owner, ip, solution));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async issueNow(owner: Owner, ip: string, solution?: PuzzleSolution): Promise<ActivationTicket> {
    const unavailable = () => {
      throw new TicketError("Could not check the account on chain; try again.", 503);
    };
    const { seed, account } = await accountOf(owner);
    // The cheap checks first: a missing or wrong solution costs no chain read.
    const proved = this.checkSolution(account, solution);
    if (await this.chain.exists(account).catch(unavailable)) throw new TicketError("This account already exists. Sign in instead.", 409);
    const expiresAt = Math.floor(this.now() / 1000) + ACTIVATION_TICKET_TTL_SEC;
    const held = (await this.sql<{ account: string }[]>`SELECT account FROM activation_tickets WHERE account = ${account}`).length > 0;
    // A renewal (the account's earlier ticket expired unused, possibly days ago) counts against the
    // caps like a new ticket and is dated now, so old tickets cannot all be renewed at once outside
    // them; its own earlier ticket is left out of the counts, so renewing never counts it twice.
    const n = await this.loadSettled(ip, held ? account : null);
    this.checkCaps(n);
    // The network may have opened more accounts since the challenge was sized (or the caller
    // moved networks): then the work asked for now is more, and a fresh challenge comes back.
    const want = proved === null ? null : this.bitsFor(n);
    if (want !== null && proved! < want) throw new TicketError("Sign-ups from this network picked up, so the check takes a little longer now.", 428, this.puzzle!.issue(account, want));
    if (held) await this.sql`UPDATE activation_tickets SET expires_at = ${expiresAt}, opened = NULL, ip = ${ip}, issued_at = now() WHERE account = ${account}`;
    else await this.sql`INSERT INTO activation_tickets (account, ip, expires_at) VALUES (${account}, ${ip}, ${expiresAt})`;
    const signature = ed25519.sign(ticketMessage(TREDIO_PROGRAM_ADDRESS, seed, BigInt(expiresAt)), this.seed);
    return { account, ownerSeed: Buffer.from(seed).toString("hex"), expiresAt, signature: Buffer.from(signature).toString("base64"), signer: this.address };
  }

  /** The bits a solution proved; null when no puzzle is asked for (off, or optional and none sent). */
  private checkSolution(account: string, solution: PuzzleSolution | undefined): number | null {
    const p = this.puzzle;
    if (!p?.enabled) return null;
    if (!solution) {
      if (p.settings.mode === "optional") return null;
      throw new TicketError("Solve the sign-up check first (this page may be out of date: reload it).", 428);
    }
    const r = p.verify(solution, account);
    if ("error" in r) throw new TicketError(`${r.error[0]!.toUpperCase()}${r.error.slice(1)}; try again.`, r.error.includes("expired") ? 428 : 400);
    return r.bits;
  }

  /**
   * The load, after reading on chain which expired tickets opened their accounts when everyone's cap
   * looks reached (at most once a minute): a ticket that expired unused stops counting toward
   * everyone's caps, so tickets requested and left unused cannot shut sign-ups for everyone.
   */
  private async loadSettled(ip: string, except: string | null = null) {
    const n = await this.load(ip, except);
    const l = this.limits;
    if ((n.hour < l.perHour && n.day < l.perDay) || this.now() - this.settledAt < SETTLE_EVERY_MS) return n;
    this.settledAt = this.now();
    const nowSec = Math.floor(this.now() / 1000);
    const open = await this.sql<{ account: string }[]>`
      SELECT account FROM activation_tickets
       WHERE opened IS NULL AND expires_at < ${nowSec} AND issued_at > now() - interval '24 hours'
       ORDER BY issued_at LIMIT ${SETTLE_BATCH}`;
    const found: Array<{ account: string; opened: boolean }> = [];
    for (let i = 0; i < open.length; i += SETTLE_CONCURRENCY) {
      const part = open.slice(i, i + SETTLE_CONCURRENCY);
      const answers = await Promise.all(part.map((t) => this.chain.exists(t.account).then((opened) => ({ account: t.account, opened })).catch(() => null)));
      for (const a of answers) if (a) found.push(a);
    }
    for (const value of [true, false]) {
      const accounts = found.filter((f) => f.opened === value).map((f) => f.account);
      if (accounts.length) await this.sql`UPDATE activation_tickets SET opened = ${value} WHERE account = ANY(${this.sql.array(accounts)}) AND expires_at < ${nowSec}`;
    }
    return found.length ? this.load(ip, except) : n;
  }

  /**
   * Tickets issued in the last hour and day: from `ip`, from its wider block (an IPv6 /64's /48,
   * which one subscriber or one server host often holds whole), and from everyone. Everyone's counts
   * leave out tickets known never to have opened their accounts; each network's count them all.
   * `except` leaves one account's own ticket out (the one being renewed).
   */
  private async load(ip: string, except: string | null = null) {
    const block = blockOf(ip);
    const [n] = await this.sql<{ ipHour: number; ipDay: number; blockHour: number; blockDay: number; hour: number; day: number }[]>`
      SELECT count(*) FILTER (WHERE ip = ${ip} AND issued_at > now() - interval '1 hour')::int AS "ipHour",
             count(*) FILTER (WHERE ip = ${ip})::int AS "ipDay",
             count(*) FILTER (WHERE ${block}::text IS NOT NULL AND starts_with(ip, ${block}) AND issued_at > now() - interval '1 hour')::int AS "blockHour",
             count(*) FILTER (WHERE ${block}::text IS NOT NULL AND starts_with(ip, ${block}))::int AS "blockDay",
             count(*) FILTER (WHERE issued_at > now() - interval '1 hour' AND opened IS NOT FALSE)::int AS "hour",
             count(*) FILTER (WHERE opened IS NOT FALSE)::int AS "day"
      FROM activation_tickets WHERE issued_at > now() - interval '24 hours' AND (${except}::text IS NULL OR account <> ${except})`;
    return n!;
  }

  private checkCaps(n: { ipHour: number; ipDay: number; blockHour: number; blockDay: number; hour: number; day: number }) {
    const l = this.limits;
    const tooMany = n.ipHour >= l.perIpPerHour || n.ipDay >= l.perIpPerDay || n.blockHour >= BLOCK_FACTOR * l.perIpPerHour || n.blockDay >= BLOCK_FACTOR * l.perIpPerDay;
    if (tooMany) {
      throw new TicketError("Too many new accounts from this network for now. Try again later, or sign in with a passkey you already have.", 429);
    }
    if (n.hour >= l.perHour || n.day >= l.perDay) throw new TicketError("Tredio is opening a lot of accounts right now. Try again in a little while.", 429);
  }

  /**
   * The work for a network that opened `ipHour` accounts this hour (or its wider block, counted a
   * third as much, whichever is more); a busy hour for everyone (half the cap) adds a doubling.
   */
  private bitsFor(n: { ipHour: number; blockHour: number; hour: number }): number {
    return this.puzzle!.bitsFor(Math.max(n.ipHour, Math.floor(n.blockHour / BLOCK_FACTOR)), n.hour * 2 >= this.limits.perHour);
  }
}

/**
 * `POST /activation-challenge` with `{ wallet }` or `{ passkey }`: the sign-up puzzle for that
 * owner's new account (404 when the puzzle is off). `POST /activation-ticket` with the same owner
 * and `puzzle: { challenge, nonces }`: the ticket. The app asks for both during sign-up, before the
 * sponsor opens the account; a 428 carries a fresh `challenge` to solve when the work went up.
 * Without a ticket key both answer 503, and the app opens the account with the user paying its rent.
 */
export function activationTicketRoutes(tickets: ActivationTickets | null, trustedProxyHops: number, now: () => number = Date.now, requestsPerHour = 20) {
  const app = new Hono();
  const owner = z.union([z.object({ wallet: z.string().min(32).max(44) }), z.object({ passkey: z.string().regex(/^0[23][0-9a-f]{64}$/, "passkey must be a 33-byte compressed key in hex") })]);
  const solution = z.object({ challenge: z.string().min(1).max(1_000), nonces: z.array(z.number().int().min(0).max(0xffff_ffff)).min(1).max(64) });
  const body = z.intersection(owner, z.object({ puzzle: solution.optional() }));
  const answer = async (c: Context, run: () => Promise<unknown>) => {
    try {
      return c.json(await run());
    } catch (e) {
      if (e instanceof TicketError) return c.json({ error: e.message, ...(e.challenge ? { challenge: e.challenge } : {}) }, e.status);
      throw e;
    }
  };
  // Puzzles are cheap to hand out but each one is a cap query: limited apart from tickets, more generously.
  app.post("/activation-challenge", rateLimit(requestsPerHour * 3, 3_600_000, (c) => `challenges:${clientIp(c, trustedProxyHops)}`, now), async (c) => {
    if (!tickets) return c.json({ error: "activation tickets are not configured" }, 503);
    const b = owner.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: b.error.issues[0]?.message ?? "bad request" }, 400);
    return answer(c, () => tickets.challenge(b.data, clientIp(c, trustedProxyHops)));
  });
  app.post("/activation-ticket", rateLimit(requestsPerHour, 3_600_000, (c) => `tickets:${clientIp(c, trustedProxyHops)}`, now), async (c) => {
    if (!tickets) return c.json({ error: "activation tickets are not configured" }, 503);
    const b = body.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: b.error.issues[0]?.message ?? "bad request" }, 400);
    const { puzzle, ...who } = b.data as z.infer<typeof body>;
    return answer(c, () => tickets.issue(who as Owner, clientIp(c, trustedProxyHops), puzzle));
  });
  return app;
}
