import { describe, expect, test } from "bun:test";
import { AccountRole, type Address, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { tredio } from "@tredio/sdk";
import { indexUnits, perpEventOf } from "../src/chain";
import { sslFor } from "../src/db";
import { mergeSeries } from "../src/executor";
import { healthReport } from "../src/health";
import { ChainError, errorNameOf, Sender, toChainError } from "../src/send";
import { capLeft, checkSession, nextUtcDay } from "../src/sessions";
import { EXECUTOR_KEY, T } from "./fakes";

const DAY = Math.floor(T / 86_400);
const session = (over: Record<string, unknown> = {}) => ({ key: EXECUTOR_KEY, expires: T + 3600, allowed: 1 << 4, dailyCap: 50_000_000n, spent: 20_000_000n, day: DAY, ...over });
const account = (sessions: ReturnType<typeof session>[]) => ({ address: "A", usdc: 0n, perpSeq: 0n, openPerps: 0, sessions });

describe("session checks", () => {
  test("pass within the cap, and say what is left", () => {
    const c = checkSession(account([session()]), EXECUTOR_KEY, T, { action: "perpOrder", outflow: 30_000_000n });
    expect(c).toMatchObject({ ok: true, capLeft: 30_000_000n });
  });

  test("a missing session, an account that is gone, an expired session or a missing bit end the grant", () => {
    expect(checkSession(account([]), EXECUTOR_KEY, T, { action: "perpOrder", outflow: 0n })).toMatchObject({ ok: false, end: "revoked" });
    expect(checkSession(null, EXECUTOR_KEY, T, { action: "perpOrder", outflow: 0n })).toMatchObject({ ok: false, end: "revoked", reason: "the trading account no longer exists" });
    expect(checkSession(account([session({ expires: T + 10 })]), EXECUTOR_KEY, T, { action: "perpOrder", outflow: 0n })).toMatchObject({ ok: false, end: "expired" });
    expect(checkSession(account([session({ allowed: 1 << 2 })]), EXECUTOR_KEY, T, { action: "perpOrder", outflow: 0n })).toMatchObject({ ok: false, end: "revoked", reason: "Autopilot's session no longer allows perpOrder" });
    // Another key's session does not count.
    expect(checkSession(account([session({ key: "Other111" })]), EXECUTOR_KEY, T, { action: "perpOrder", outflow: 0n })).toMatchObject({ ok: false, end: "revoked" });
  });

  test("a spent cap waits for the next UTC day; a new day resets it as the program does", () => {
    const c = checkSession(account([session()]), EXECUTOR_KEY, T, { action: "perpOrder", outflow: 31_000_000n });
    expect(c).toMatchObject({ ok: false, end: null, capped: true, until: nextUtcDay(T) });
    expect(capLeft(session(), T)).toBe(30_000_000n);
    expect(capLeft(session({ day: DAY - 1 }), T)).toBe(50_000_000n);
    expect(capLeft(session({ spent: 60_000_000n }), T)).toBe(0n);
    // Closes move nothing out, so they go out even with the cap spent.
    expect(checkSession(account([session({ spent: 50_000_000n })]), EXECUTOR_KEY, T, { action: "perpOrder", outflow: 0n }).ok).toBe(true);
  });
});

describe("chain helpers", () => {
  test("acceptable indexes round inward, and infinity is unbounded", () => {
    expect(indexUnits(51.5000004, true)).toBe(51_500_000n);
    expect(indexUnits(48.4999996, false)).toBe(48_500_000n);
    expect(indexUnits(0, false)).toBe(0n);
    expect(indexUnits(Number.POSITIVE_INFINITY, true)).toBe((1n << 64n) - 1n);
  });

  test("decodes the program's perp events for one position only", async () => {
    const account = (await generateKeyPairSigner()).address;
    const other = (await generateKeyPairSigner()).address;
    const closed = tredio.getPositionClosedEventEncoder().encode({ account, seq: 3n, trendNumber: 7, exitIndex: 53_200_000n, pnl: 2_134_000n, funding: 0n, fee: 42_000n, payout: 22_052_000n, retired: false });
    expect(perpEventOf(closed, account, 3n)).toEqual({ kind: "closed", exitIndex: 53_200_000n, pnl: 2_134_000n, funding: 0n, fee: 42_000n, payout: 22_052_000n, retired: false });
    expect(perpEventOf(closed, account, 4n)).toBeNull();
    expect(perpEventOf(closed, other, 3n)).toBeNull();
    const refunded = tredio.getPerpRefundedEventEncoder().encode({ account, seq: 3n, reason: 2, margin: 20_000_000n });
    expect(perpEventOf(refunded, account, 3n)).toEqual({ kind: "refunded", reason: 2, margin: 20_000_000n });
    const opened = tredio.getPositionOpenedEventEncoder().encode({ account, seq: 3n, trendNumber: 7, isLong: true, qty: 10n ** 18n, margin: 19_960_079n, entryIndex: 50_500_000n, fee: 39_921n, fillRun: 9n });
    expect(perpEventOf(opened, account, 3n)).toMatchObject({ kind: "opened", entryIndex: 50_500_000n, fee: 39_921n });
    expect(perpEventOf(new Uint8Array(40), account, 3n)).toBeNull();
  });

  test("merges mirrored index history with the registry's checkpoints, the chain's value winning", () => {
    expect(mergeSeries([{ t: 1, v: 10 }, { t: 3, v: 30 }], [{ t: 3, v: 31 }, { t: 2, v: 20 }])).toEqual([{ t: 1, v: 10 }, { t: 2, v: 20 }, { t: 3, v: 31 }]);
  });

  test("TLS follows the URL, and otherwise stays off only on this machine and the Compose network", () => {
    expect(sslFor("postgres://tredio:pw@localhost:5432/tredio")).toBe(false);
    expect(sslFor("postgres://tredio:pw@postgres:5432/tredio")).toBe(false);
    expect(sslFor("postgres://u:pw@db.example.com:5432/tredio")).toBe("require");
    expect(sslFor("postgres://u:pw@db.example.com/tredio?sslmode=disable")).toBe(false);
  });
});

describe("sending", () => {
  test("names the program's error from its logs", () => {
    expect(errorNameOf(["Program log: AnchorError occurred. Error Code: DailyCapReached. Error Number: 6003."])).toBe("DailyCapReached");
    expect(errorNameOf(["Allocate: account Address { .. } already in use"])).toBe("AccountInUse");
    expect(errorNameOf(["Program log: hello"])).toBeNull();
    expect(toChainError({ message: "preflight failed", context: { logs: ["Error Code: SessionExpired."] } })).toMatchObject({ code: "SessionExpired", retryable: false });
    expect(toChainError(new Error("fetch failed"))).toMatchObject({ code: "Unavailable", retryable: true });
    expect(toChainError(new Error("fetch failed api-key=secret")).message).not.toContain("secret");
  });

  const rpc = (statuses: Array<{ err?: unknown; confirmationStatus?: string } | null>) => {
    let i = 0;
    return {
      getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }) }),
      getSignatureStatuses: () => ({ send: async () => ({ value: [statuses[Math.min(i++, statuses.length - 1)] ?? null] }) }),
      getTransaction: () => ({ send: async () => ({ meta: { logMessages: ["Program log: Error Code: IndexStale."] } }) }),
    } as never;
  };
  const sponsorFetch = (answer: { status: number; body: unknown }) => {
    const calls: Array<{ url: string; body?: string }> = [];
    const impl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body as string | undefined });
      if (!init) return Response.json({ feePayer: "8Y6p2utz4KwTVkNDHwvuTSWmdxgVVi8jEPv42Qv19QvU" });
      return Response.json(answer.body, { status: answer.status });
    }) as unknown as typeof fetch;
    return { impl, calls };
  };
  /** One instruction the session key signs, as a perp request would. */
  const signedBy = (signer: KeyPairSigner) => async () => [{ programAddress: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address, accounts: [{ address: signer.address, role: AccountRole.READONLY_SIGNER, signer }], data: new Uint8Array([1]) }];

  test("goes through the sponsor first and confirms what it sent", async () => {
    const signer = await generateKeyPairSigner();
    const f = sponsorFetch({ status: 200, body: { signature: "SponsoredSig" } });
    const sender = new Sender(rpc([null, { confirmationStatus: "confirmed" }]), { sponsorUrl: "http://sponsor", fetch: f.impl, sleep: async () => {} });
    expect(await sender.send(signer, signedBy(signer), 100_000)).toEqual({ signature: "SponsoredSig", via: "sponsor" });
    expect(JSON.parse(f.calls[1]!.body!).transaction).toBeString();
    expect(sender.stats.sponsored).toBe(1);
  });

  test("a sponsor refusal of the transaction itself carries the program's error; a busy sponsor without a fee payer is retryable", async () => {
    const signer = await generateKeyPairSigner();
    const refused = new Sender(rpc([]), { sponsorUrl: "http://sponsor", fetch: sponsorFetch({ status: 400, body: { error: "the transaction fails", logs: ["Program log: Error Code: DailyCapReached."] } }).impl, sleep: async () => {} });
    await expect(refused.send(signer, signedBy(signer), 100_000)).rejects.toMatchObject({ code: "DailyCapReached", retryable: false });
    const busy = new Sender(rpc([]), { sponsorUrl: "http://sponsor", fetch: sponsorFetch({ status: 429, body: { error: "this key reached its sponsored transactions for now" } }).impl, sleep: async () => {} });
    await expect(busy.send(signer, signedBy(signer), 100_000)).rejects.toMatchObject({ code: "SponsorBusy", retryable: true });
    expect(busy.stats).toMatchObject({ sponsorRefusals: 1, lastSponsorRefusal: "this key reached its sponsored transactions for now" });
  });

  test("a sponsored transaction that lands and fails is a ChainError with its logs", async () => {
    const signer = await generateKeyPairSigner();
    const sender = new Sender(rpc([{ err: { InstructionError: [2, { Custom: 6030 }] } }]), { sponsorUrl: "http://sponsor", fetch: sponsorFetch({ status: 200, body: { signature: "Failed" } }).impl, sleep: async () => {} });
    const err = (await sender.send(signer, signedBy(signer), 100_000).catch((e) => e)) as ChainError;
    expect(err).toBeInstanceOf(ChainError);
    expect(err).toMatchObject({ code: "IndexStale", signature: "Failed", retryable: false });
  });
});

describe("health", () => {
  const base = {
    status: () => ({ lastTickAt: T - 10, lastTickMs: 40, lastError: null, failingTicks: 0, kill: { engaged: false, reason: null }, rules: 1, grants: 1, ticks: 9 }),
    stats: async () => ({ rules: 1, grants: 1, follows: 0, leaders: 0, inFlight: 0, today: { filled: 2, unfilled: 1, failed: 0 } }),
    cluster: "devnet",
    tickSec: 15,
    sessionKey: EXECUTOR_KEY,
    sponsorUrl: "http://sponsor",
    sends: () => ({ sponsored: 3, selfPaid: 0, sponsorRefusals: 0, lastSponsorRefusal: null }),
    now: () => T * 1000,
  };

  test("ok while ticking, with facts for the status page", async () => {
    const r = await healthReport(base);
    expect(r.httpStatus).toBe(200);
    expect(r.body).toMatchObject({ ok: true, service: "autopilot", sessionKey: EXECUTOR_KEY, alerts: {} });
    expect(JSON.stringify(r.body.facts)).toContain("3 sponsored");
  });

  test("degrades on a stale loop, a poor fee payer or an ended bot session", async () => {
    expect((await healthReport({ ...base, status: () => ({ ...base.status(), lastTickAt: T - 600 }) })).body.alerts).toMatchObject({ stale: "no tick for 600s" });
    const poor = await healthReport({ ...base, feePayer: async () => ({ address: "F", balanceSol: 0.01 }) });
    expect(poor.httpStatus).toBe(503);
    expect(poor.body.alerts).toMatchObject({ feePayer: "the fee payer holds 0.0100 SOL, below 0.05" });
    const bot = await healthReport({ ...base, bot: async () => ({ account: "B", sessionKey: "K", expiresAt: T - 1 }) });
    expect(bot.httpStatus).toBe(503);
    expect(bot.body.alerts).toMatchObject({ botSession: "the bot's session has ended; grant it again" });
    const soon = await healthReport({ ...base, bot: async () => ({ account: "B", sessionKey: "K", expiresAt: T + 3600 }) });
    expect(soon.body.alerts).toMatchObject({ botSession: "the bot's session ends in 1h; grant it again" });
  });
});
