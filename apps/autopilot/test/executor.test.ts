import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Sql } from "../src/db";
import type { ExecutorDb } from "../src/db";
import { Executor } from "../src/executor";
import { silentLog } from "../src/log";
import { ChainError } from "../src/send";
import { BOT, BOT_KEY, DB_NOTICE, DB_URL, EXECUTOR_KEY, FakeChain, freshDb, grant, rule, T, trend, USER } from "./fakes";

if (!DB_URL) console.warn(DB_NOTICE);

/** Index 40 half an hour ago, 50 now: +25% over the rule's 30-minute window. */
const rising = (now: number) => [
  { t: now - 3600, v: 40 },
  { t: now - 1800, v: 40 },
  { t: now - 60, v: 50 },
];
const breakout = {
  name: "SOL breakout",
  trend: "crypto:sol",
  entry: { attentionChangePct: 10, windowMin: 30, minIndex: 0, smartMoney: "any", side: "long" },
  size: { marginUsdc: 20, leverage: 2 },
  exits: { stopLossPct: 10, takeProfitPct: 5, maxHoldMin: 0 },
  limits: { maxPositionUsdc: 100, maxDailyLossUsdc: 30, cooldownMin: 0 },
};

describe.skipIf(!DB_URL)("executor", () => {
  let sql: Sql;
  let db: ExecutorDb;
  let chain: FakeChain;
  let exec: Executor;
  const at = (now: number) => {
    chain.now = now;
    return exec.tick(now);
  };
  const position = async (id?: number) => (await sql<Record<string, unknown>[]>`SELECT * FROM autopilot_positions WHERE ${id ?? null}::bigint IS NULL OR id = ${id ?? null} ORDER BY id DESC LIMIT 1`)[0]!;
  const orders = () => sql<Record<string, unknown>[]>`SELECT * FROM autopilot_orders ORDER BY id`;
  const events = async (event: string) => (await sql<{ detail: Record<string, unknown>; rule_id: string | null }[]>`SELECT detail, rule_id FROM autopilot_audit WHERE event = ${event} ORDER BY id`).map((r) => r.detail);
  const ruleRow = async (id: number) => (await sql<{ status: string; status_reason: string | null }[]>`SELECT status, status_reason FROM autopilot_rules WHERE id = ${id}`)[0]!;

  beforeEach(async () => {
    if (sql) await sql.end();
    ({ sql, db } = await freshDb());
    chain = new FakeChain();
    chain.trends = [trend({ history: rising(T) })];
    exec = new Executor(db, chain, { openSlippageBps: 300, maxConsecutiveFailures: 3, maxAttempts: 3, killEnv: false, netflowMaxAgeSec: 3600 }, silentLog);
  });
  afterAll(async () => sql?.end());

  test("a rule opens a perp through the account's session, the keeper fills it, and the rule takes profit", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    const id = await rule(sql, USER, breakout);

    await at(T);
    expect(chain.sent).toEqual([{ kind: "open", signer: "executor", owner: USER, seq: 0n, acceptableIndex: 51_500_000n, margin: 20_000_000n, leverageBps: 20_000 }]);
    let p = await position();
    expect(p).toMatchObject({ status: "opening", perp_seq: "0", market: "crypto:sol", side: "long", rule_id: String(id) });
    expect((await orders())[0]).toMatchObject({ status: "sent", action: "open", signature: "sig1", worst_price: 51.5 });

    chain.fill(50.5);
    await at(T + 60);
    p = await position();
    expect(p).toMatchObject({ status: "open", entry_price: 50.5 });
    // 10 bps of a 2x notional comes out of the 20 USDC margin.
    expect(p.margin_usdc as number).toBeCloseTo(19.960079, 6);
    expect(p.fees_usdc as number).toBeCloseTo(0.039921, 6);

    // +5.1% from the entry: take profit, with an unbounded floor so the exit is never refunded.
    chain.trends = [trend({ index: 53.1, history: [...rising(T), { t: T + 100, v: 53.1 }] })];
    await at(T + 120);
    expect(chain.sent[1]).toMatchObject({ kind: "close", seq: 0n, acceptableIndex: 0n });
    expect((await position()).status).toBe("closing");

    chain.fill(53.2);
    await at(T + 180);
    p = await position(1);
    expect(p).toMatchObject({ status: "closed", exit_price: 53.2, close_reason: "take_profit" });
    // About 0.79 contracts times 2.7 points, less both fees: what the payout returned over the 20 USDC put in.
    const size = (19.960079 * 2) / 50.5;
    expect(p.pnl_usdc as number).toBeCloseTo(size * 2.7 - 0.039921 - (size * 53.2 * 10) / 10_000, 4);
    expect((await orders()).slice(0, 2).map((o) => o.status)).toEqual(["filled", "filled"]);
    expect((await events("order_filled")).length).toBe(2);
    // Attention is still up, so with no cooldown the rule enters again on the same tick.
    expect(chain.sent[2]).toMatchObject({ kind: "open", seq: 1n });
  });

  test("a revoked session ends the grant and pauses the account's rules and follows, with why", async () => {
    chain.open(USER, 100, []);
    await grant(sql, USER);
    const id = await rule(sql, USER, breakout);
    await sql`INSERT INTO follows (follower, leader, settings) VALUES (${USER}, 'LeaderTradingAccount111111111111111111111111', ${sql.json({ mode: "ratio", maxMarginUsdc: 50, maxDailyLossUsdc: 20 } as never)})`;
    await at(T);
    expect(chain.sent).toEqual([]);
    const g = (await sql<{ status: string; status_reason: string | null }[]>`SELECT status, status_reason FROM autopilot_grants WHERE owner = ${USER}`)[0]!;
    expect(g.status).toBe("revoked");
    expect(g.status_reason).toContain("revoked");
    const r = await ruleRow(id);
    expect(r.status).toBe("paused");
    expect(r.status_reason).toContain("it was revoked");
    expect((await sql`SELECT status, status_reason FROM follows`)[0]).toMatchObject({ status: "paused", status_reason: expect.stringContaining("revoked") });
    expect(await events("grant_ended")).toEqual([expect.objectContaining({ status: "revoked", sessionKey: EXECUTOR_KEY, pausedRules: [id] })]);
  });

  test("an expired session ends the grant as expired; one without perp orders as revoked", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY, expires: T - 1 }]);
    await grant(sql, USER);
    await rule(sql, USER, breakout);
    await at(T);
    expect((await sql`SELECT status FROM autopilot_grants`)[0]).toEqual({ status: "expired" });
    expect((await events("grant_ended"))[0]!.reason).toContain("expired at");

    chain.open(USER, 100, [{ key: EXECUTOR_KEY, allowed: 1 << 2 }]);
    await grant(sql, USER);
    await at(T + 15);
    expect((await sql`SELECT status FROM autopilot_grants`)[0]).toEqual({ status: "revoked" });
    expect((await events("grant_ended"))[1]!.reason).toBe("Autopilot's session no longer allows perpOrder");
    expect(chain.sent).toEqual([]);
  });

  test("a grant for another executor's key is left alone", async () => {
    chain.open(USER, 100, []);
    await grant(sql, USER, "SomeOtherExecutorKey111111111111111111111111");
    const id = await rule(sql, USER, breakout);
    await at(T);
    expect((await sql`SELECT status FROM autopilot_grants`)[0]).toEqual({ status: "active" });
    expect(await ruleRow(id)).toMatchObject({ status: "enabled" });
    expect(await events("waiting")).toEqual([{ reason: "no active Autopilot grant for this executor's key" }]);
  });

  test("a spent daily cap waits for the next UTC day without pausing anything", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY, dailyCap: 30, spent: 15 }]);
    await grant(sql, USER);
    const id = await rule(sql, USER, breakout);
    await at(T);
    await at(T + 15);
    expect(chain.sent).toEqual([]);
    expect(await ruleRow(id)).toMatchObject({ status: "enabled" });
    expect((await sql`SELECT status FROM autopilot_grants`)[0]).toEqual({ status: "active" });
    const notices = await events("daily_cap_reached");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.until).toBe((Math.floor(T / 86_400) + 1) * 86_400);
    expect((await events("waiting")).at(-1)!.reason).toContain("the session's daily cap has 15.00 USDC left today");

    // The next UTC day the cap is whole again.
    const tomorrow = (Math.floor(T / 86_400) + 1) * 86_400 + 600;
    chain.trends = [trend({ history: rising(tomorrow), updatedAt: tomorrow - 30 })];
    await at(tomorrow);
    expect(chain.sent).toHaveLength(1);
  });

  test("the program's own daily-cap refusal is unfilled and waits, not a failure", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    const id = await rule(sql, USER, breakout);
    chain.failNext.push(new ChainError("DailyCapReached: refused", "DailyCapReached", false));
    await at(T);
    expect((await orders())[0]).toMatchObject({ status: "unfilled", error: "the session's daily cap is spent until the next UTC day" });
    expect((await position()).status).toBe("failed");
    expect(await events("daily_cap_reached")).toHaveLength(1);
    expect(await ruleRow(id)).toMatchObject({ status: "enabled" });
    expect(await db.consecutiveFailures(id)).toBe(0);
  });

  test("a refunded request is unfilled with the keeper's reason, and the rule tries again", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    const id = await rule(sql, USER, breakout);
    await at(T);
    chain.refund(2);
    await at(T + 60);
    const [first, second] = await orders();
    expect(first).toMatchObject({ status: "unfilled", error: "refunded: the index moved past the acceptable index" });
    expect(second).toMatchObject({ status: "sent", intent: `rule:${id}:open:2` });
    expect(chain.sent.map((s) => s.seq)).toEqual([0n, 1n]);
    expect(await ruleRow(id)).toMatchObject({ status: "enabled" });
  });

  test("a request whose number another trade took goes out with the account's next number", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    await rule(sql, USER, breakout);
    let once = true;
    chain.beforeOpen = () => {
      if (!once) return;
      once = false;
      chain.accounts.get(USER)!.perpSeq = 1n;
    };
    await at(T);
    expect(chain.sent).toEqual([expect.objectContaining({ kind: "open", seq: 1n })]);
    expect((await position()).perp_seq).toBe("1");
  });

  test("after a restart, a request that landed is found on chain instead of being sent again", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    const id = await rule(sql, USER, breakout);
    // The order was recorded and its request landed, but the executor stopped before it recorded the signature.
    const { order } = await db.startOrder({ intent: `rule:${id}:open:1`, owner: USER, market: "crypto:sol", action: "open", side: "long", size: 0.8, worstPrice: 51.5, leverage: 2, reason: "x", at: T, position: { ruleId: id, followId: null, signal: {}, perpSeq: 0n, marginUsdc: 20 } });
    const signature = await chain.requestOpen("executor", { owner: USER, seq: 0n, trendNumber: 7, slot: 6, isLong: true, margin: 20_000_000n, leverageBps: 20_000, acceptableIndex: 51_500_000n });
    await at(T + 30);
    expect((await orders())[0]).toMatchObject({ id: String(order.id), status: "pending" });
    await at(T + 120);
    expect((await orders())[0]).toMatchObject({ status: "sent", signature });
    expect(chain.sent).toHaveLength(1);
    chain.fill(50);
    await at(T + 150);
    expect((await position()).status).toBe("open");
  });

  test("after a restart, a request that never landed is sent again", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    const id = await rule(sql, USER, breakout);
    await db.startOrder({ intent: `rule:${id}:open:1`, owner: USER, market: "crypto:sol", action: "open", side: "long", size: 0.8, worstPrice: 51.5, leverage: 2, reason: "x", at: T, position: { ruleId: id, followId: null, signal: {}, perpSeq: 0n, marginUsdc: 20 } });
    await at(T + 120);
    expect(chain.sent).toEqual([expect.objectContaining({ kind: "open", seq: 0n, margin: 20_000_000n })]);
    expect((await orders())).toHaveLength(1);
    expect((await orders())[0]).toMatchObject({ status: "sent" });
  });

  test("a liquidation closes the position outside Autopilot, with the margin lost", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    await rule(sql, USER, { ...breakout, exits: { ...breakout.exits, stopLossPct: 40 } });
    await at(T);
    chain.fill(50);
    await at(T + 30);
    chain.liquidate(USER, 0n, 25);
    await at(T + 60);
    const p = await position(1);
    expect(p).toMatchObject({ status: "closed", close_reason: "liquidated", exit_price: 25 });
    expect(p.pnl_usdc as number).toBeCloseTo(-20, 6);
    // The rule is free to enter again (no cooldown): a new request went out.
    expect(chain.sent.map((x) => x.seq)).toEqual([0n, 1n]);
    expect(await events("position_closed_externally")).toHaveLength(1);
  });

  test("three failed orders in a row pause the rule", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    const id = await rule(sql, USER, breakout);
    for (let i = 0; i < 3; i++) {
      chain.failNext.push(new ChainError("BadLeverage", "BadLeverage", false));
      await at(T + i * 15);
    }
    expect(await ruleRow(id)).toMatchObject({ status: "paused", status_reason: "3 orders failed in a row: BadLeverage" });
  });

  test("an order that cannot reach the chain stays pending and is given up after its attempts", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    await rule(sql, USER, breakout);
    chain.failNext.push(new ChainError("down", "Unavailable", true), new ChainError("down", "Unavailable", true), new ChainError("down", "Unavailable", true));
    await at(T);
    expect((await orders())[0]).toMatchObject({ status: "pending", attempts: 1 });
    await at(T + 100);
    await at(T + 200);
    expect((await orders())[0]).toMatchObject({ status: "failed", attempts: 3 });
    expect((await position(1)).status).toBe("failed");
  });

  test("the kill switch closes a rule's position and opens nothing", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    await rule(sql, USER, breakout);
    await at(T);
    chain.fill(50);
    await at(T + 30);
    await sql`INSERT INTO autopilot_control (key, value) VALUES ('kill', ${sql.json({ engaged: true, reason: "drill" } as never)})`;
    await at(T + 60);
    expect(chain.sent.map((s) => s.kind)).toEqual(["open", "close"]);
    chain.fill(50);
    await at(T + 90);
    expect(await position()).toMatchObject({ status: "closed", close_reason: "kill" });
    await at(T + 120);
    expect(chain.sent).toHaveLength(2);
    expect((await events("waiting")).at(-1)).toEqual({ reason: "Autopilot is halted: drill" });
  });

  test("the bot's rules trade through the bot's own session key, with no grant", async () => {
    chain.open(BOT, 1_000, [{ key: BOT_KEY }]);
    await rule(sql, BOT, breakout, "bot");
    await at(T);
    expect(chain.sent).toEqual([expect.objectContaining({ kind: "open", signer: "bot", owner: BOT })]);
  });

  test("a rule on a trend that is not listed pauses; a stale index waits", async () => {
    chain.open(USER, 100, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    const id = await rule(sql, USER, { ...breakout, trend: "topic:gone" });
    const stale = await rule(sql, USER, breakout);
    chain.trends = [trend({ history: rising(T), tradable: false })];
    await at(T);
    expect(await ruleRow(id)).toMatchObject({ status: "paused", status_reason: "topic:gone is not listed in the registry" });
    expect(await ruleRow(stale)).toMatchObject({ status: "enabled" });
    expect((await events("waiting")).at(-1)!.reason).toContain("crypto:sol's index is stale until the next oracle report");
    expect(chain.sent).toEqual([]);
  });
});
