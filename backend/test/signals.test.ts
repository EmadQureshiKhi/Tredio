import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { type Address, getAddressDecoder } from "@solana/kit";
import { API_SCOPES, tredio } from "@tredio/sdk";
import { channelMessage, epochOf, openSignal, signalCommitment, signalMessage } from "@tredio/autopilot";
import { Hono } from "hono";
import { UsedSignatures } from "../src/api/used-signatures";
import type { SignedIn } from "../src/api/user-auth";
import type { Sql } from "../src/db";
import { moderationRoutes } from "../src/social/moderation";
import { accessMemo, COMMIT_MEMO_PREFIX, readLogs, type TxFacts } from "../src/signals/chain";
import { openStoredSignal, pauseLapsedSignalFollows, signalAccessActive, signalsRoutes } from "../src/signals/routes";
import { testDb } from "./helpers";

/**
 * Paid signals on Postgres: a leader's channel, a signal committed in a memo the API sends, the
 * feed sealed until the reveal, viewing keys for the leader and for buyers whose deposit into the
 * leader's account (with the purchase memo) the API read back, and follows of a channel paused
 * when access ends.
 */

const NOW = 1_794_000_000;
const addr = (seed: number) => getAddressDecoder().decode(ed25519.getPublicKey(new Uint8Array(32).fill(seed)));
const LEADER_ACCOUNT = addr(11);
const BUYER = addr(12);
const OTHER = addr(13);
const SECRET = new Uint8Array(32).fill(3);
const secretKey = ed25519.utils.randomSecretKey();
const IDENTITY = getAddressDecoder().decode(ed25519.getPublicKey(secretKey));
const sign = (message: string) => Buffer.from(ed25519.sign(new TextEncoder().encode(message), secretKey)).toString("base64");
/** Base58 transaction signatures, one per letter. */
const tx = (c: string) => c.repeat(88);

/** Purchase transactions the fake chain holds, by signature, and the memos the API sent. */
let txs = new Map<string, TxFacts>();
let memos: string[] = [];
let memoFails = false;
const memo = {
  send: async (text: string) => {
    if (memoFails) throw new Error("blockhash expired");
    memos.push(text);
    return { signature: tx(String.fromCharCode(65 + memos.length)), at: now + 5 };
  },
};
const purchase = (o: { to?: string; amount?: bigint; memo?: string; at?: number; ok?: boolean }): TxFacts => ({
  ok: o.ok ?? true,
  at: o.at ?? now,
  memos: [o.memo ?? accessMemo(IDENTITY, BUYER)],
  deposits: [{ account: o.to ?? LEADER_ACCOUNT, from: BUYER, amount: o.amount ?? 5_000_000n }],
});

let sql: Sql;
let now = NOW;
/** The signed-in account comes from a header, as the real middleware sets it from a token; every key here holds every scope (scopes.test.ts checks them). */
const signedIn: SignedIn = () => async (c, next) => {
  const user = c.req.header("x-user");
  if (!user) return c.json({ error: "sign in" }, 401);
  c.set("user", user);
  c.set("token", "t");
  c.set("scopes", [...API_SCOPES]);
  await next();
};
const MARKET = "crypto:btc";
const app = () => signalsRoutes({ sql, secret: SECRET, memo, readTx: async (sig) => txs.get(sig) ?? null, signedIn, used: new UsedSignatures(sql, () => now * 1000), mark: async (m) => (m === MARKET ? 76 : null), now: () => now * 1000 });
const call = async <T>(method: string, path: string, body?: unknown, user?: string) => {
  const res = await app().request(path, { method, headers: { "content-type": "application/json", ...(user ? { "x-user": user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as T };
};

async function openChannel(o: { price?: string; delay?: number } = {}) {
  const body = { priceUsdc: o.price ?? "5000000", periodDays: 30, revealDelaySec: o.delay ?? 3600, issuedAt: now };
  return call<{ channel: { leader: string; account: string } }>("PUT", "/signals/channel", { caller: IDENTITY, ...body, signature: sign(channelMessage(body)) });
}

const fields = { kind: "open" as const, market: MARKET, side: "long" as const, marginUsdc: 100, leverage: 2, note: "breakout" };
/** A signal signed now; the API commits it in a memo landing 5 seconds later. */
async function publish(over: Partial<typeof fields> = {}) {
  const issuedAt = now;
  const signed = { ...fields, ...over, issuedAt };
  const commitment = await signalCommitment(IDENTITY, signed);
  const res = await call<{ signal: { id: number; revealAt: number; commitment: string; commitTx: string }; error?: string }>("POST", "/signals", {
    caller: IDENTITY,
    signal: { ...fields, ...over },
    issuedAt,
    signature: sign(await signalMessage(IDENTITY, signed)),
  });
  return { ...res, commitment };
}

beforeAll(async () => {
  sql = await testDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await sql`TRUNCATE moderation_log, signal_access, signals, signal_channels, follows, callers, used_signatures RESTART IDENTITY CASCADE`;
  await sql`INSERT INTO callers (address, handle, linked_account) VALUES (${IDENTITY}, 'chartist', ${LEADER_ACCOUNT})`;
  txs = new Map();
  memos = [];
  memoFails = false;
  now = NOW;
});

describe("channels", () => {
  test("a linked caller opens a channel with its key's signature; an unlinked one or a bad signature cannot", async () => {
    const bad = { priceUsdc: "5000000", periodDays: 30, revealDelaySec: 3600, issuedAt: now };
    expect((await call("PUT", "/signals/channel", { caller: IDENTITY, ...bad, signature: sign(channelMessage({ ...bad, priceUsdc: "1" })) })).status).toBe(401);
    await sql`UPDATE callers SET linked_account = NULL`;
    expect((await openChannel()).status).toBe(409);
    await sql`UPDATE callers SET linked_account = ${LEADER_ACCOUNT}`;
    const ok = await openChannel();
    expect(ok.status).toBe(200);
    expect(ok.body.channel).toMatchObject({ leader: IDENTITY, account: LEADER_ACCOUNT, handle: "chartist", price_usdc: "5000000", reveal_delay_sec: 3600 });
    const list = await call<{ channels: Array<{ leaderId: string; signals: number }> }>("GET", "/signals/channels");
    expect(list.body.channels).toEqual([expect.objectContaining({ leaderId: `signals:${IDENTITY}`, signals: 0 })]);
  });

  test("a signed channel works once, so an older price cannot be sent again over a newer one", async () => {
    const signed = (priceUsdc: string, issuedAt: number) => {
      const body = { priceUsdc, periodDays: 30, revealDelaySec: 3600, issuedAt };
      return { caller: IDENTITY, ...body, signature: sign(channelMessage(body)) };
    };
    const older = signed("5000000", now - 10);
    expect((await call("PUT", "/signals/channel", older)).status).toBe(200);
    expect((await call("PUT", "/signals/channel", signed("9000000", now))).status).toBe(200);
    expect(await call("PUT", "/signals/channel", older)).toEqual({ status: 409, body: { error: "this channel change was already applied; sign a new one" } });
    expect((await call<{ channels: Array<{ price_usdc: string }> }>("GET", "/signals/channels")).body.channels[0]?.price_usdc).toBe("9000000");
  });

  test("a channel run from a labelled account carries its label", async () => {
    await openChannel();
    const labelled = signalsRoutes({ sql, secret: SECRET, memo, readTx: async () => null, signedIn, used: new UsedSignatures(sql, () => now * 1000), mark: async () => 76, labels: async (a) => new Map(a.map((x) => [x, 2 as const])), now: () => now * 1000 });
    const res = await labelled.request("/signals/channels");
    expect(((await res.json()) as { channels: Array<{ label: number }> }).channels.map((c) => c.label)).toEqual([2]);
    expect((await call<{ channels: Array<{ label: number }> }>("GET", "/signals/channels")).body.channels.map((c) => c.label)).toEqual([0]);
  });
});

describe("signals", () => {
  test("a signal is committed in a memo carrying its hash, then stays sealed until its reveal", async () => {
    await openChannel();
    const ok = await publish();
    expect(ok.status).toBe(201);
    expect(memos).toEqual([COMMIT_MEMO_PREFIX + ok.commitment]);
    expect(ok.body.signal).toMatchObject({ commitment: ok.commitment, commitTx: tx("B"), revealAt: NOW + 5 + 3600 });
    // The same signal is refused before another memo is paid for.
    expect((await publish()).status).toBe(409);
    expect(memos).toHaveLength(1);

    const sealed = await call<{ signals: Array<{ signal: unknown; commitment: string; commitTx: string; epoch: number }> }>("GET", `/signals?leader=${IDENTITY}`);
    expect(sealed.body.signals).toHaveLength(1);
    expect(sealed.body.signals[0]).toMatchObject({ signal: null, commitment: ok.commitment, commitTx: tx("B"), epoch: epochOf(NOW) });
    now = NOW + 5 + 3600;
    const open = await call<{ signals: Array<{ signal: Record<string, unknown> | null }> }>("GET", "/signals");
    expect(open.body.signals[0]!.signal).toMatchObject({ ...fields, leader: IDENTITY, issuedAt: NOW, price: 76 });
  });

  test("refuses a trend with no live perp, leverage past the perps' cap, and stores nothing when the memo fails", async () => {
    await openChannel();
    expect((await publish({ market: "topic:gone" })).status).toBe(409);
    expect((await publish({ leverage: 5 })).status).toBe(400);
    memoFails = true;
    expect((await publish()).status).toBe(502);
    expect((await sql`SELECT count(*)::int AS n FROM signals`)[0]!.n).toBe(0);
  });

  test("an admin hides a signal from the feed and the channel's count, and restores it, as with calls and posts", async () => {
    await openChannel();
    const { body } = await publish();
    const admin = new Hono<{ Variables: { admin: string } }>()
      .use("*", async (c, next) => {
        c.set("admin", OTHER);
        await next();
      })
      .route("/", moderationRoutes({ sql, open: (x) => openStoredSignal(SECRET, x) }));
    const listed = (await (await admin.request("/social/signals")).json()) as { total: number; rows: Array<{ identifier: string; signal: { note: string } | null; commitTx: string }> };
    expect(listed.total).toBe(1);
    expect(listed.rows[0]).toMatchObject({ identifier: MARKET, signal: { note: "breakout" }, commitTx: body.signal.commitTx });
    const sealed = new Hono<{ Variables: { admin: string } }>().route("/", moderationRoutes({ sql }));
    expect(((await (await sealed.request("/social/signals")).json()) as { rows: Array<{ identifier: string; signal: unknown }> }).rows[0]).toMatchObject({ identifier: "sealed", signal: null });
    const act = (what: "hide" | "restore") => admin.request(`/social/signals/${body.signal.id}/${what}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "abuse in the note" }) });
    expect((await act("hide")).status).toBe(200);
    expect((await call<{ signals: unknown[] }>("GET", "/signals")).body.signals).toHaveLength(0);
    expect((await call<{ channels: Array<{ signals: number }> }>("GET", "/signals/channels")).body.channels[0]!.signals).toBe(0);
    expect((await act("hide")).status).toBe(409);
    expect((await act("restore")).status).toBe(200);
    expect((await call<{ signals: unknown[] }>("GET", "/signals")).body.signals).toHaveLength(1);
    const [log] = await sql<{ action: string; target: string }[]>`SELECT action, target FROM moderation_log ORDER BY id LIMIT 1`;
    expect(log).toEqual({ action: "hide_signal", target: `signals:${body.signal.id}` });
  });
});

describe("reading a transaction's logs", () => {
  const TREDIO = "HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN";
  const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
  test("counts a memo and a deposit only in their own program's frame", () => {
    const logs = [
      `Program ${MEMO} invoke [1]`,
      'Program log: Memo (len 20): "tredio-signals:a:b"',
      `Program ${MEMO} consumed 100 of 200000 compute units`,
      `Program ${MEMO} success`,
      "Program Fake1111111111111111111111111111111111 invoke [1]",
      'Program log: Memo (len 20): "tredio-signals:x:y"',
      "Program Fake1111111111111111111111111111111111 success",
      `Program ${TREDIO} invoke [1]`,
      "Program log: Instruction: Deposit",
      "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]",
      "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success",
      "Program data: b40aLaEjZDk=",
      `Program ${TREDIO} success`,
    ];
    // The data line is too short to be a deposit: nothing is counted from it, and the look-alike memo is ignored.
    expect(readLogs(logs, TREDIO)).toEqual({ memos: ["tredio-signals:a:b"], deposits: [] });
  });

  test("decodes the program's Deposited event, and ignores the same bytes logged by another program", () => {
    const event = Buffer.from(tredio.getDepositedEventEncoder().encode({ account: LEADER_ACCOUNT as Address, from: BUYER as Address, amount: 5_000_000n, balance: 7_000_000n })).toString("base64");
    const memo = accessMemo(IDENTITY, BUYER);
    const logs = [
      `Program ${MEMO} invoke [1]`,
      `Program log: Memo (len ${memo.length}): ${JSON.stringify(memo)}`,
      `Program ${MEMO} success`,
      `Program ${TREDIO} invoke [1]`,
      "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]",
      `Program data: ${event}`,
      "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success",
      `Program data: ${event}`,
      `Program ${TREDIO} success`,
    ];
    expect(readLogs(logs, TREDIO)).toEqual({ memos: [memo], deposits: [{ account: LEADER_ACCOUNT, from: BUYER, amount: 5_000_000n }] });
  });
});

describe("early access", () => {
  test("viewing keys go to the leader and to buyers whose deposit the chain shows, for the weeks they paid for", async () => {
    await openChannel();
    const signal = await publish();
    const [row] = await sql<{ iv: string; ciphertext: string; epoch: number }[]>`SELECT iv, ciphertext, epoch FROM signals`;

    const leader = await call<{ keys: Array<{ epoch: number; key: string }> }>("GET", `/signals/${IDENTITY}/keys`, undefined, LEADER_ACCOUNT);
    expect(leader.status).toBe(200);
    expect(leader.body.keys.length).toBeGreaterThan(1);
    const none = await call<{ priceUsdc: string; payTo: string; memo: string }>("GET", `/signals/${IDENTITY}/keys`, undefined, BUYER);
    expect(none).toMatchObject({ status: 402, body: { priceUsdc: "5000000", payTo: LEADER_ACCOUNT, memo: accessMemo(IDENTITY, BUYER) } });

    // Too little, into the wrong account, with another buyer's memo, or a failed transaction: no access.
    txs.set(tx("f"), purchase({ amount: 4_999_999n }));
    txs.set(tx("g"), purchase({ to: OTHER }));
    txs.set(tx("h"), purchase({ memo: accessMemo(IDENTITY, OTHER) }));
    txs.set(tx("p"), purchase({ ok: false }));
    for (const h of ["f", "g", "h", "p"]) expect((await call("POST", `/signals/${IDENTITY}/access`, { tx: tx(h) }, BUYER)).status).toBe(400);
    // A stale payment does not count either, and one the chain does not know yet is a retry.
    txs.set(tx("i"), purchase({ at: now - 7200 }));
    expect((await call("POST", `/signals/${IDENTITY}/access`, { tx: tx("i") }, BUYER)).status).toBe(400);
    expect((await call("POST", `/signals/${IDENTITY}/access`, { tx: tx("z") }, BUYER)).status).toBe(409);

    txs.set(tx("j"), purchase({ at: now - 30 }));
    const bought = await call<{ startsAt: number; expiresAt: number }>("POST", `/signals/${IDENTITY}/access`, { tx: tx("j") }, BUYER);
    expect(bought).toMatchObject({ status: 201, body: { startsAt: NOW, expiresAt: NOW + 30 * 86_400 } });
    expect((await call("POST", `/signals/${IDENTITY}/access`, { tx: tx("j") }, BUYER)).status).toBe(409);
    // A renewal starts where the current access ends.
    txs.set(tx("k"), purchase({}));
    expect((await call<{ expiresAt: number }>("POST", `/signals/${IDENTITY}/access`, { tx: tx("k") }, BUYER)).body.expiresAt).toBe(NOW + 60 * 86_400);

    const keys = await call<{ keys: Array<{ epoch: number; key: string }>; expiresAt: number }>("GET", `/signals/${IDENTITY}/keys`, undefined, BUYER);
    expect(keys.status).toBe(200);
    expect(keys.body.keys.map((k) => k.epoch)).toEqual([epochOf(NOW)]);
    const opened = await openSignal(keys.body.keys[0]!.key, row!, signal.commitment);
    expect(opened).toMatchObject({ ...fields, price: 76 });
    expect(await call<{ active: boolean }>("GET", `/signals/${IDENTITY}/access`, undefined, BUYER)).toMatchObject({ body: { active: true } });
  });

  test("a follow of a channel needs active access, and pauses when it ends", async () => {
    await openChannel();
    const leader = `signals:${IDENTITY}`;
    expect(await signalAccessActive(sql, BUYER, leader, NOW)).toBe(false);
    await sql`INSERT INTO signal_access (buyer, leader, starts_at, expires_at, amount, payment_tx) VALUES (${BUYER}, ${IDENTITY}, ${NOW}, ${NOW + 86_400}, 5000000, ${tx("m")})`;
    expect(await signalAccessActive(sql, BUYER, leader, NOW)).toBe(true);
    expect(await signalAccessActive(sql, BUYER, OTHER, NOW)).toBe(false);
    await sql`INSERT INTO follows (follower, leader, settings) VALUES (${BUYER}, ${leader}, '{}'), (${BUYER}, ${OTHER}, '{}')`;
    expect(await pauseLapsedSignalFollows(sql, NOW + 60)).toBe(0);
    expect(await pauseLapsedSignalFollows(sql, NOW + 86_400)).toBe(1);
    const rows = await sql<{ leader: string; status: string; status_reason: string | null }[]>`SELECT leader, status, status_reason FROM follows ORDER BY id`;
    expect(rows.map((r) => r.status)).toEqual(["paused", "active"]);
    expect(rows[0]!.status_reason).toContain("early access to these signals ended");
  });
});
