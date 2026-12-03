import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { approvalMessage, ownerApprovalDigest, ownerRequests, pdas, solvePuzzle, ticketMessage, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import { SignupPuzzle } from "../src/activation/puzzle";
import { ActivationTickets, blockOf, TicketError } from "../src/activation/tickets";
import { OwnerApprovals } from "../src/api/owner-approval";
import type { AccountView } from "../src/api/solana-auth";
import { verifyMessageSignature } from "../src/api/solana-auth";
import { AccountKeys, SignInError, signInMessage } from "../src/api/user-auth";
import type { Sql } from "../src/db";
import { testDb } from "./helpers";

/**
 * Sign-in by an account's wallet or an active session key (read on chain), activation tickets the
 * program accepts, and owner approvals signed by the wallet, each with what is refused.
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
const keysFor = (accounts: Record<string, AccountView>) =>
  new AccountKeys(
    async (a) => accounts[a] ?? null,
    async (_a, k) => k === EXECUTOR.address,
    30_000,
    () => NOW * 1000,
  );
const signIn = (signer: ReturnType<typeof key>, issuedAt = NOW, account: string = ACCOUNT) => ({ account, signer: signer.address, issuedAt, signature: signer.sign(signInMessage(account, signer.address, issuedAt)) });

describe("sign-in", () => {
  const accounts = { [ACCOUNT]: view([{ key: SESSION.address, expires: NOW + 3600, dailyCap: 1n, allowed: 4 }, { key: EXECUTOR.address, expires: NOW + 86_400, dailyCap: 1n, allowed: 16 }]) };

  test("the wallet that owns the account signs in for twelve hours; a session key until its expiry", async () => {
    const keys = keysFor(accounts);
    expect(await keys.verify(signIn(WALLET), NOW)).toEqual({ account: ACCOUNT, signer: WALLET.address, expiresAt: NOW + 12 * 3600 });
    expect(await keys.verify(signIn(SESSION), NOW)).toEqual({ account: ACCOUNT, signer: SESSION.address, expiresAt: NOW + 3600 });
    expect(await keys.stillActive(ACCOUNT, SESSION.address)).toBe(true);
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
    await sql`TRUNCATE activation_tickets, owner_approvals`;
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
});
