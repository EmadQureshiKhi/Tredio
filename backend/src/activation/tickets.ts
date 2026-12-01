import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { type Address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { pdas, ticketMessage, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import { Hono } from "hono";
import { z } from "zod";
import { clientIp, rateLimit } from "../api/rate-limit";
import { base58Decode, isSolanaAddress } from "../api/solana-auth";
import type { Sql } from "../db";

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
 */

export interface TicketLimits {
  perIpPerHour: number;
  perIpPerDay: number;
  perHour: number;
  perDay: number;
}

export class TicketError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 429 | 503,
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

export class ActivationTickets {
  private readonly seed: Uint8Array;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly sql: Sql,
    private readonly chain: AccountLookup,
    secretKey: string,
    private readonly limits: TicketLimits,
    private readonly now: () => number = Date.now,
  ) {
    this.seed = ed25519Seed(secretKey);
  }

  /** The ticket signer's address, which the program's config must name. */
  get address(): string {
    return getAddressDecoder().decode(ed25519.getPublicKey(this.seed));
  }

  /** A ticket for `owner`, asked for from client address `ip`. One at a time, so concurrent requests cannot pass a cap together. */
  issue(owner: Owner, ip: string): Promise<ActivationTicket> {
    const run = this.queue.then(() => this.issueNow(owner, ip));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async issueNow(owner: Owner, ip: string): Promise<ActivationTicket> {
    const unavailable = () => {
      throw new TicketError("Could not check the account on chain; try again.", 503);
    };
    const { seed, account } = await accountOf(owner);
    if (await this.chain.exists(account).catch(unavailable)) throw new TicketError("This account already exists. Sign in instead.", 409);
    const expiresAt = Math.floor(this.now() / 1000) + ACTIVATION_TICKET_TTL_SEC;
    const renewed = await this.sql`UPDATE activation_tickets SET expires_at = ${expiresAt} WHERE account = ${account} RETURNING account`;
    if (renewed.length === 0) {
      const [n] = await this.sql<{ ipHour: number; ipDay: number; hour: number; day: number }[]>`
        SELECT count(*) FILTER (WHERE ip = ${ip} AND issued_at > now() - interval '1 hour')::int AS "ipHour",
               count(*) FILTER (WHERE ip = ${ip})::int AS "ipDay",
               count(*) FILTER (WHERE issued_at > now() - interval '1 hour')::int AS "hour",
               count(*)::int AS "day"
        FROM activation_tickets WHERE issued_at > now() - interval '24 hours'`;
      const l = this.limits;
      if (n!.ipHour >= l.perIpPerHour || n!.ipDay >= l.perIpPerDay) {
        throw new TicketError("Too many new accounts from this network for now. Try again later, or sign in with a passkey you already have.", 429);
      }
      if (n!.hour >= l.perHour || n!.day >= l.perDay) throw new TicketError("Tredio is opening a lot of accounts right now. Try again in a little while.", 429);
      await this.sql`INSERT INTO activation_tickets (account, ip, expires_at) VALUES (${account}, ${ip}, ${expiresAt})`;
    }
    const signature = ed25519.sign(ticketMessage(TREDIO_PROGRAM_ADDRESS, seed, BigInt(expiresAt)), this.seed);
    return { account, ownerSeed: Buffer.from(seed).toString("hex"), expiresAt, signature: Buffer.from(signature).toString("base64"), signer: this.address };
  }
}

/**
 * `POST /activation-ticket` with `{ wallet }` (an address) or `{ passkey }` (33-byte compressed
 * P-256 key, hex): the app asks during sign-up, before the sponsor opens the account. Without a
 * ticket key the API answers 503, and the app opens the account with the user paying its rent.
 */
export function activationTicketRoutes(tickets: ActivationTickets | null, trustedProxyHops: number, now: () => number = Date.now, requestsPerHour = 20) {
  const app = new Hono();
  const body = z.union([z.object({ wallet: z.string().min(32).max(44) }), z.object({ passkey: z.string().regex(/^0[23][0-9a-f]{64}$/, "passkey must be a 33-byte compressed key in hex") })]);
  app.post("/activation-ticket", rateLimit(requestsPerHour, 3_600_000, (c) => `tickets:${clientIp(c, trustedProxyHops)}`, now), async (c) => {
    if (!tickets) return c.json({ error: "activation tickets are not configured" }, 503);
    const b = body.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: b.error.issues[0]?.message ?? "bad request" }, 400);
    try {
      return c.json(await tickets.issue(b.data, clientIp(c, trustedProxyHops)));
    } catch (e) {
      if (e instanceof TicketError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });
  return app;
}
