import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { approvalMessage, ownerApprovalDigest, ownerRequests, pdas, ticketMessage, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import { ActivationTickets, TicketError } from "../src/activation/tickets";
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
