import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { getAddressDecoder, getAddressEncoder, getBase58Decoder } from "@solana/kit";
import { approvalMessage, ownerApprovalDigest, ownerRequests, pdas, solvePuzzle, ticketMessage, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import { SignupPuzzle } from "../src/activation/puzzle";
import { ActivationTickets, blockOf, TicketError } from "../src/activation/tickets";
import { OwnerApprovals } from "../src/api/owner-approval";
import type { AccountView } from "../src/api/solana-auth";
import { Hono } from "hono";
import { ADMIN_WINDOW_SEC, adminAuth, adminMessage } from "../src/api/admin-auth";
import { verifyMessageSignature } from "../src/api/solana-auth";
import { type SignatureLedger, signatureFingerprint, UsedSignatures } from "../src/api/used-signatures";
import { AccountKeys, SIGN_IN_WINDOW_SEC, SignInError, signInMessage } from "../src/api/user-auth";
import type { Sql } from "../src/db";
import { testDb } from "./helpers";

/**
 * Sign-in by an account's wallet or an active session key (read on chain), each signed sign-in and
 * admin request working once, activation tickets the program accepts, and owner approvals signed by
 * the wallet, each with what is refused.
 */

const key = (seed: number) => {
  const secret = new Uint8Array(32).fill(seed);
  const address = getAddressDecoder().decode(ed25519.getPublicKey(secret));
  return { address, sign: (m: string) => Buffer.from(ed25519.sign(new TextEncoder().encode(m), secret)).toString("base64") };
};
const WALLET = key(31);
const SESSION = key(32);
const EXECUTOR = key(33);
const STRANGER = key(34);
const NOW = 1_794_000_000;
const ACCOUNT = await pdas.walletAccount(WALLET.address);

const view = (sessions: AccountView["sessions"] = []): AccountView => ({ kind: 0, wallet: WALLET.address, label: 0, usdc: 0n, sessions });
/** The ledger in memory, as the Postgres one answers (by the signature's bytes), for tests with no database. */
const memoryLedger = (): SignatureLedger => {
  const spent = new Set<string>();
  return {
    spend: async (signature) => {
      const f = signatureFingerprint(signature);
      if (!f || spent.has(f)) return false;
      spent.add(f);
      return true;
    },
  };
};
const keysFor = (accounts: Record<string, AccountView>, used: SignatureLedger = memoryLedger()) =>
  new AccountKeys(
    async (a) => accounts[a] ?? null,
    async (_a, k) => k === EXECUTOR.address,
    used,
    30_000,
    () => NOW * 1000,
  );
/** The same signature in base58, which the API reads as well as base64. */
const base58 = (b64: string) => getBase58Decoder().decode(Buffer.from(b64, "base64"));
const signIn = (signer: ReturnType<typeof key>, issuedAt = NOW, account: string = ACCOUNT) => ({ account, signer: signer.address, issuedAt, signature: signer.sign(signInMessage(account, signer.address, issuedAt)) });

describe("sign-in", () => {
  const accounts = { [ACCOUNT]: view([{ key: SESSION.address, expires: NOW + 3600, dailyCap: 1n, allowed: 4 }, { key: EXECUTOR.address, expires: NOW + 86_400, dailyCap: 1n, allowed: 16 }]) };

  test("the wallet that owns the account signs in for twelve hours; a session key, however narrow, until its expiry, with its action bits", async () => {
    const keys = keysFor(accounts);
    expect(await keys.verify(signIn(WALLET), NOW)).toEqual({ account: ACCOUNT, signer: WALLET.address, kind: "wallet", allowed: 0xff, expiresAt: NOW + 12 * 3600 });
    expect(await keys.verify(signIn(SESSION), NOW)).toEqual({ account: ACCOUNT, signer: SESSION.address, kind: "session", allowed: 4, expiresAt: NOW + 3600 });
    expect(await keys.stillActive(ACCOUNT, SESSION.address)).toBe(true);
    expect(await keys.grant(ACCOUNT, SESSION.address)).toEqual({ kind: "session", allowed: 4, activeUntil: NOW + 3600 });
  });

  test("a key the account does not hold, the executor's key, a stale or forged signature, and a missing account are refused", async () => {
    const keys = keysFor(accounts);
    await expect(keys.verify(signIn(STRANGER), NOW)).rejects.toThrow(SignInError);
    await expect(keys.verify(signIn(EXECUTOR), NOW)).rejects.toThrow(/Autopilot/);
    await expect(keys.verify(signIn(WALLET, NOW - 600), NOW)).rejects.toThrow(/expired/);
    await expect(keys.verify({ ...signIn(WALLET), signature: STRANGER.sign(signInMessage(ACCOUNT, WALLET.address, NOW)) }, NOW)).rejects.toThrow(/bad signature/);
    await expect(keys.verify(signIn(WALLET, NOW, STRANGER.address), NOW)).rejects.toThrow(/not this account's wallet/);
    const expired = keysFor({ [ACCOUNT]: view([{ key: SESSION.address, expires: NOW - 1, dailyCap: 1n, allowed: 4 }]) });
    await expect(expired.verify(signIn(SESSION), NOW)).rejects.toThrow(SignInError);
  });

  test("signatures may be base64 or base58, and addresses are case-sensitive", () => {
    const message = "Tredio sign-in";
    const sig = Uint8Array.from(Buffer.from(WALLET.sign(message), "base64"));
    const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = BigInt(`0x${Buffer.from(sig).toString("hex")}`);
    let b58 = "";
    while (n > 0n) {
      b58 = B58[Number(n % 58n)] + b58;
      n /= 58n;
    }
    expect(verifyMessageSignature(WALLET.address, message, b58)).toBe(true);
    expect(verifyMessageSignature(WALLET.address.toLowerCase(), message, WALLET.sign(message))).toBe(false);
  });

  test("a signed sign-in works once: sent again, or in base58, it is refused; one refused for another reason is not spent", async () => {
    const used = memoryLedger();
    const keys = keysFor(accounts, used);
    const body = signIn(SESSION);
    expect((await keys.verify(body, NOW)).signer).toBe(SESSION.address);
    await expect(keys.verify(body, NOW)).rejects.toThrow("this sign-in was already used");
    await expect(keys.verify({ ...body, signature: base58(body.signature) }, NOW)).rejects.toThrow("this sign-in was already used");
    // A key the account does not hold yet (its session not on chain): refused, and its signature not spent, so it may be sent again.
    const pending = signIn(STRANGER);
    const later = keysFor({ [ACCOUNT]: view([{ key: STRANGER.address, expires: NOW + 3600, dailyCap: 1n, allowed: 4 }]) }, used);
    await expect(keys.verify(pending, NOW)).rejects.toThrow(/not this account's wallet/);
    expect((await later.verify(pending, NOW)).signer).toBe(STRANGER.address);
    await expect(later.verify(pending, NOW)).rejects.toThrow("this sign-in was already used");
  });
});

describe("database-backed", () => {
  let sql: Sql;
  beforeAll(async () => {
    sql = await testDb();
  });
  afterAll(async () => {
    await sql.end();
  });
  beforeEach(async () => {
    await sql`TRUNCATE activation_tickets, owner_approvals, used_signatures`;
  });

  const TICKET_SEED = new Uint8Array(32).fill(40);
  const ticketSecret = JSON.stringify([...TICKET_SEED, ...ed25519.getPublicKey(TICKET_SEED)]);
  const limits = { perIpPerHour: 2, perIpPerDay: 10, perHour: 30, perDay: 150 };

  test("a ticket for a fresh wallet signs the program's ticket message for its account; an existing account gets none", async () => {
    const existing = new Set<string>();
    const tickets = new ActivationTickets(sql, { exists: async (a) => existing.has(a) }, ticketSecret, limits, () => NOW * 1000);
    const t = await tickets.issue({ wallet: STRANGER.address }, "203.0.113.5");
    expect(t.account).toBe(await pdas.walletAccount(STRANGER.address));
    expect(t.expiresAt).toBe(NOW + 600);
    expect(t.signer).toBe(getAddressDecoder().decode(ed25519.getPublicKey(TICKET_SEED)));
    const message = ticketMessage(TREDIO_PROGRAM_ADDRESS, Uint8Array.from(getAddressEncoder().encode(STRANGER.address)), BigInt(t.expiresAt));
    expect(ed25519.verify(Uint8Array.from(Buffer.from(t.signature, "base64")), message, ed25519.getPublicKey(TICKET_SEED))).toBe(true);
    // Asking again renews without counting twice; a third fresh wallet from the address hits the cap.
    await tickets.issue({ wallet: STRANGER.address }, "203.0.113.5");
    await tickets.issue({ wallet: SESSION.address }, "203.0.113.5");
    await expect(tickets.issue({ wallet: EXECUTOR.address }, "203.0.113.5")).rejects.toThrow(/Too many new accounts/);
    existing.add(ACCOUNT);
    const e = await tickets.issue({ wallet: WALLET.address }, "198.51.100.1").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TicketError);
    expect((e as TicketError).status).toBe(409);
  });

  test("an IPv6 /48 opens at most three networks' worth of accounts, however many /64s it rotates through", async () => {
    expect(blockOf("2001:0db8:0001:0002::/64")).toBe("2001:0db8:0001:");
    expect(blockOf("203.0.113.5")).toBeNull();
    const tickets = new ActivationTickets(sql, { exists: async () => false }, ticketSecret, limits, () => NOW * 1000);
    // perIpPerHour is 2, so the /48 may open 6 an hour: one from each of six /64s.
    for (let i = 0; i < 6; i++) await tickets.issue({ wallet: key(50 + i).address }, `2001:0db8:0001:000${i}::/64`);
    await expect(tickets.issue({ wallet: key(60).address }, "2001:0db8:0001:0009::/64")).rejects.toThrow(/Too many new accounts/);
    // Another /48 is untouched.
    await tickets.issue({ wallet: key(61).address }, "2001:0db8:0002:0000::/64");
  });

  test("everyone's caps stop counting a ticket that expired without opening its account; each network's caps still count it", async () => {
    let clock = NOW * 1000;
    const opened = new Set<string>();
    let reads = 0;
    const chain = { exists: async (a: string) => (reads++, opened.has(a)) };
    const tickets = new ActivationTickets(sql, chain, ticketSecret, { perIpPerHour: 1, perIpPerDay: 10, perHour: 3, perDay: 150 }, () => clock);
    const [a, b, c] = [await tickets.issue({ wallet: key(70).address }, "198.51.100.1"), await tickets.issue({ wallet: key(71).address }, "198.51.100.2"), await tickets.issue({ wallet: key(72).address }, "198.51.100.3")];
    // Three tickets that may still open their accounts fill everyone's hour.
    await expect(tickets.issue({ wallet: key(73).address }, "198.51.100.4")).rejects.toThrow(/opening a lot of accounts/);
    // Only the third ticket's account opens; then all three expire.
    opened.add(c.account);
    clock = (NOW + 601) * 1000;
    reads = 0;
    await tickets.issue({ wallet: key(73).address }, "198.51.100.4");
    expect(reads).toBe(1 + 3); // the new account's check, then the three expired tickets read once
    const rows = await sql<{ account: string; opened: boolean | null }[]>`SELECT account, opened FROM activation_tickets WHERE account = ANY(${sql.array([a.account, b.account, c.account])}) ORDER BY account`;
    expect(Object.fromEntries(rows.map((r) => [r.account, r.opened]))).toEqual({ [a.account]: false, [b.account]: false, [c.account]: true });
    // The first network's unused ticket still counts toward its own cap.
    await expect(tickets.issue({ wallet: key(74).address }, "198.51.100.1")).rejects.toThrow(/Too many new accounts/);
  });

  test("renewing a ticket that expired unused counts against the caps like a new one and is dated when renewed", async () => {
    const tickets = new ActivationTickets(sql, { exists: async () => false }, ticketSecret, { perIpPerHour: 2, perIpPerDay: 10, perHour: 30, perDay: 150 }, () => NOW * 1000);
    // Three accounts ticketed two days ago, from three networks; their tickets expired unused and count toward no cap today.
    const old = [key(80), key(81), key(82)];
    for (const [i, k] of old.entries()) await tickets.issue({ wallet: k.address }, `198.51.100.${20 + i}`);
    await sql`UPDATE activation_tickets SET issued_at = now() - interval '2 days'`;
    // Renewing them all from one network: the first two fit its hour, the third is refused like a new ticket.
    await tickets.issue({ wallet: old[0]!.address }, "203.0.113.50");
    await tickets.issue({ wallet: old[1]!.address }, "203.0.113.50");
    await expect(tickets.issue({ wallet: old[2]!.address }, "203.0.113.50")).rejects.toThrow(/Too many new accounts/);
    const rows = await sql<{ account: string; ip: string; recent: boolean }[]>`SELECT account, ip, issued_at > now() - interval '1 minute' AS recent FROM activation_tickets ORDER BY ip`;
    expect(rows.filter((r) => r.recent).map((r) => r.ip)).toEqual(["203.0.113.50", "203.0.113.50"]);
    // A renewal at the network's cap still goes through: its own ticket does not count twice.
    await tickets.issue({ wallet: old[1]!.address }, "203.0.113.50");
  });

  test("with the sign-up puzzle, a new ticket needs a solved challenge for its account, sized for the caller's network", async () => {
    const puzzle = (mode: "required" | "optional") => (seed: Uint8Array) => new SignupPuzzle(seed, { mode, bits: 4, count: 4, maxExtraBits: 3 }, () => NOW * 1000);
    const tickets = new ActivationTickets(sql, { exists: async () => false }, ticketSecret, { ...limits, perIpPerHour: 5 }, () => NOW * 1000, puzzle("required"));
    const solved = async (owner: { wallet: string }, ip: string) => {
      const c = await tickets.challenge(owner, ip);
      return { challenge: c.challenge, nonces: solvePuzzle(Buffer.from(c.salt, "hex"), Uint8Array.from(getAddressEncoder().encode(c.account as never)), c.bits, c.count), bits: c.bits };
    };
    const status = (p: Promise<unknown>) => p.then(() => 200, (e: unknown) => (e as TicketError).status);
    // No solution, another account's solution, or a wrong one: no ticket and nothing counted.
    expect(await status(tickets.issue({ wallet: STRANGER.address }, "203.0.113.5"))).toBe(428);
    const forWallet = await solved({ wallet: WALLET.address }, "203.0.113.5");
    expect(await status(tickets.issue({ wallet: STRANGER.address }, "203.0.113.5", forWallet))).toBe(400);
    expect(await status(tickets.issue({ wallet: WALLET.address }, "203.0.113.5", { ...forWallet, nonces: [0, 0, 0, 0] }))).toBe(400);
    expect((await sql`SELECT count(*)::int AS n FROM activation_tickets`)[0]!.n).toBe(0);
    // The first three accounts from a network cost the base work; the fourth twice that.
    const a = await solved({ wallet: WALLET.address }, "203.0.113.5");
    expect(a.bits).toBe(4);
    await tickets.issue({ wallet: WALLET.address }, "203.0.113.5", a);
    // The same solution again only renews that account's ticket.
    await tickets.issue({ wallet: WALLET.address }, "203.0.113.5", a);
    expect((await sql`SELECT count(*)::int AS n FROM activation_tickets`)[0]!.n).toBe(1);
    await tickets.issue({ wallet: STRANGER.address }, "203.0.113.5", await solved({ wallet: STRANGER.address }, "203.0.113.5"));
    const b = await solved({ wallet: EXECUTOR.address }, "203.0.113.5");
    expect(b.bits).toBe(4);
    const c = await solved({ wallet: SESSION.address }, "203.0.113.5");
    await tickets.issue({ wallet: EXECUTOR.address }, "203.0.113.5", b);
    // `c` was sized before the third account opened: it is refused with a fresh, harder challenge.
    const stale = await tickets.issue({ wallet: SESSION.address }, "203.0.113.5", c).catch((e: unknown) => e as TicketError);
    expect(stale).toBeInstanceOf(TicketError);
    expect((stale as TicketError).status).toBe(428);
    expect((stale as TicketError).challenge).toMatchObject({ account: await pdas.walletAccount(SESSION.address), bits: 5 });
    expect((await solved({ wallet: SESSION.address }, "203.0.113.5")).bits).toBe(5);
    // Another network still starts at the base work.
    expect((await solved({ wallet: SESSION.address }, "198.51.100.1")).bits).toBe(4);
    // A network at its cap is refused before it solves anything.
    const capped = new ActivationTickets(sql, { exists: async () => false }, ticketSecret, { ...limits, perIpPerHour: 3 }, () => NOW * 1000, puzzle("required"));
    expect(await status(capped.challenge({ wallet: SESSION.address }, "203.0.113.5"))).toBe(429);
    // Optional: a page without the puzzle still gets a ticket, and a sent solution is still checked.
    const optional = new ActivationTickets(sql, { exists: async () => false }, ticketSecret, limits, () => NOW * 1000, puzzle("optional"));
    expect(await status(optional.issue({ wallet: SESSION.address }, "192.0.2.9"))).toBe(200);
    const fresh = key(35);
    expect(await status(optional.issue({ wallet: fresh.address }, "192.0.2.9", { ...forWallet }))).toBe(400);
  });

  test("an owner approval is the wallet's signature over the approval digest, spent once", async () => {
    const approvals = new OwnerApprovals(sql, async (a) => (a === ACCOUNT ? { wallet: WALLET.address, passkey: null } : null), "devnet", "tredio.bid", () => NOW * 1000);
    const request = ownerRequests.follow(STRANGER.address, { mode: "ratio" });
    const challenge = (await approvals.issue(ACCOUNT, "follow"))!;
    expect(challenge).toMatchObject({ expiresAt: NOW + 300, cluster: "devnet" });
    const digest = ownerApprovalDigest({ cluster: "devnet", account: ACCOUNT, request, nonce: challenge.nonce, expiresAt: challenge.expiresAt });
    const signedBy = (k: ReturnType<typeof key>) => ({ kind: "wallet", nonce: challenge.nonce, signature: k.sign(approvalMessage(digest)) });
    expect(await approvals.check(ACCOUNT, request, signedBy(SESSION))).toMatchObject({ status: 403 });
    expect(await approvals.check(ACCOUNT, ownerRequests.follow(EXECUTOR.address, {}), signedBy(WALLET))).toMatchObject({ status: 403 });
    expect(await approvals.check(ACCOUNT, request, signedBy(WALLET))).toBeNull();
    expect(await approvals.check(ACCOUNT, request, signedBy(WALLET))).toMatchObject({ status: 403, body: { error: "this approval is no longer valid; try again" } });
  });

  test("a passkey owner's approval passes only under the program's passkey rules: user verified, from the app, for this digest", async () => {
    const sk = p256.utils.randomSecretKey();
    const passkey = Buffer.from(p256.getPublicKey(sk, true)).toString("hex");
    const approvals = new OwnerApprovals(sql, async (a) => (a === ACCOUNT ? { wallet: null, passkey } : null), "devnet", "tredio.bid", () => NOW * 1000);
    const request = ownerRequests.linkIdentity(STRANGER.address);
    const challenge = (await approvals.issue(ACCOUNT, "link-identity"))!;
    const digest = ownerApprovalDigest({ cluster: "devnet", account: ACCOUNT, request, nonce: challenge.nonce, expiresAt: challenge.expiresAt });
    const assertion = (flags: number, origin = "https://app.tredio.bid") => {
      const client = Buffer.from(`{"type":"webauthn.get","challenge":"${Buffer.from(digest).toString("base64url")}","origin":"${origin}","crossOrigin":false}`);
      const auth = new Uint8Array([...sha256(new TextEncoder().encode("tredio.bid")), flags, 0, 0, 0, 7]);
      const sig = p256.sign(sha256(new Uint8Array([...auth, ...sha256(Uint8Array.from(client))])), sk, { prehash: false });
      return { kind: "passkey", nonce: challenge.nonce, authenticator_data: Buffer.from(auth).toString("base64url"), client_data_json: client.toString("base64url"), signature: Buffer.from(sig).toString("hex") };
    };
    // User present but not verified (a tap), and a page on another origin: the program refuses both, so the API does too.
    expect(await approvals.check(ACCOUNT, request, assertion(0x01))).toMatchObject({ status: 403 });
    expect(await approvals.check(ACCOUNT, request, assertion(0x05, "https://evil.example"))).toMatchObject({ status: 403 });
    // Refusals spend nothing: the owner's verified approval from the app still passes, once.
    expect(await approvals.check(ACCOUNT, request, assertion(0x05))).toBeNull();
    expect(await approvals.check(ACCOUNT, request, assertion(0x05))).toMatchObject({ status: 403, body: { error: "this approval is no longer valid; try again" } });
  });

  test("signatures are spent in Postgres by their bytes, once, until their window passes", async () => {
    let now = NOW;
    const used = new UsedSignatures(sql, () => now * 1000);
    const sig = WALLET.sign("one");
    expect(await used.spend(sig, NOW + SIGN_IN_WINDOW_SEC)).toBe(true);
    expect(await used.spend(sig, NOW + SIGN_IN_WINDOW_SEC)).toBe(false);
    expect(await used.spend(base58(sig), NOW + SIGN_IN_WINDOW_SEC)).toBe(false);
    // Requests racing with one signature: exactly one spends it.
    const raced = WALLET.sign("two");
    const results = await Promise.all(Array.from({ length: 8 }, () => used.spend(raced, NOW + SIGN_IN_WINDOW_SEC)));
    expect(results.filter(Boolean)).toHaveLength(1);
    // Kept while the window lasts, dropped once it has passed.
    expect(await used.prune(NOW + SIGN_IN_WINDOW_SEC)).toBe(0);
    now = NOW + SIGN_IN_WINDOW_SEC + 1;
    expect(await used.prune()).toBe(2);
    expect((await sql`SELECT count(*)::int AS n FROM used_signatures`)[0]!.n).toBe(0);
  });

  test("a sign-in replayed against the API's ledger is refused, after a restart too", async () => {
    const accounts = { [ACCOUNT]: view([{ key: SESSION.address, expires: NOW + 3600, dailyCap: 1n, allowed: 4 }]) };
    const body = signIn(SESSION);
    expect((await keysFor(accounts, new UsedSignatures(sql, () => NOW * 1000)).verify(body, NOW)).signer).toBe(SESSION.address);
    // Another process, or the API after a restart: the same ledger.
    await expect(keysFor(accounts, new UsedSignatures(sql, () => NOW * 1000)).verify(body, NOW + 60)).rejects.toThrow("this sign-in was already used");
  });

  test("a signed admin request works once, whichever process sees it", async () => {
    const app = () =>
      new Hono<{ Variables: { admin: string; token: string | null } }>()
        .use("*", adminAuth([WALLET.address], "s".repeat(64), async () => false, new UsedSignatures(sql, () => NOW * 1000), () => NOW * 1000))
        .post("/v1/admin/session", (c) => c.json({ admin: c.get("admin") }));
    const body = "{}";
    const nonce = "n".repeat(24);
    const signature = WALLET.sign(adminMessage("POST", "/v1/admin/session", NOW, nonce, body));
    const send = (a: ReturnType<typeof app>, sig = signature) =>
      a.request("http://api.test/v1/admin/session", { method: "POST", headers: { "content-type": "application/json", "x-tredio-account": WALLET.address, "x-tredio-timestamp": String(NOW), "x-tredio-nonce": nonce, "x-tredio-signature": sig }, body });
    expect((await send(app())).status).toBe(200);
    const replay = await send(app());
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "signature already used" });
    // A signature by another key is refused before anything is spent; the accepted one is kept for its window.
    const forged = await send(app(), STRANGER.sign(adminMessage("POST", "/v1/admin/session", NOW, nonce, body)));
    expect(await forged.json()).toEqual({ error: "bad signature" });
    expect((await sql`SELECT expires_at::int AS e FROM used_signatures`).map((r) => r.e)).toEqual([NOW + ADMIN_WINDOW_SEC]);
  });
});
