import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { sealSignal, type Signal, signalCommitment, viewingKey, epochOf } from "@tredio/autopilot";
import { accountLeaders, Copier } from "../src/copier";
import type { ExecutorDb, Sql } from "../src/db";
import { Executor } from "../src/executor";
import { silentLog } from "../src/log";
import { signalLeaders, withoutSignals } from "../src/signals";
import { DB_NOTICE, DB_URL, EXECUTOR_KEY, FakeChain, freshDb, grant, LEADER, T, trend, USER } from "./fakes";

if (!DB_URL) console.warn(DB_NOTICE);

const IDENTITY = "5SoKEUZBNTdg9eBC7WeokysGj3WTHyV7KZG6iLCdv5CM";
const SECRET = new Uint8Array(32).fill(9);
const settings = { mode: "ratio", ratio: 0.5, fixedMarginUsdc: 0, maxMarginUsdc: 100, maxLeverage: 3, maxDailyLossUsdc: 50, maxSlippagePct: 2, maxOpenLossUsdc: 8 };

describe.skipIf(!DB_URL)("copy-trading", () => {
  let sql: Sql;
  let db: ExecutorDb;
  let chain: FakeChain;
  let exec: Executor;
  const at = (now: number) => {
    chain.now = now;
    return exec.tick(now);
  };
  const copies = () => sql<Record<string, unknown>[]>`SELECT * FROM autopilot_positions ORDER BY id`;
  const skipped = async () => (await sql<{ detail: { reason: string } }[]>`SELECT detail FROM autopilot_audit WHERE event = 'copy_skipped' ORDER BY id`).map((r) => r.detail.reason);

  const setup = async (leader: string, withSignals = false) => {
    ({ sql, db } = await freshDb());
    chain = new FakeChain();
    chain.trends = [trend()];
    chain.open(USER, 500, [{ key: EXECUTOR_KEY }]);
    await grant(sql, USER);
    await sql`INSERT INTO follows (follower, leader, settings) VALUES (${USER}, ${leader}, ${sql.json(settings as never)})`;
    const accounts = accountLeaders(chain);
    const leaders = withSignals ? signalLeaders({ sql, secret: SECRET, others: accounts, now: () => chain.now * 1000 }) : withoutSignals(accounts);
    let copier: Copier | null = null;
    exec = new Executor(db, chain, { openSlippageBps: 300, maxConsecutiveFailures: 3, maxAttempts: 3, killEnv: false, netflowMaxAgeSec: 3600 }, silentLog, async (ctx) => copier?.tick(ctx));
    copier = new Copier(db, exec, leaders, silentLog);
  };

  beforeEach(async () => {
    if (sql) await sql.end();
  });
  afterAll(async () => sql?.end());

  test("copies a leader's new perp at the follow's ratio, and its close", async () => {
    await setup(LEADER);
    // Held before the follow (on another trend): recorded, not copied.
    const ai = trend({ identifier: "topic:ai", number: 8, slot: 7, index: 30 });
    chain.trends.push(ai);
    chain.leaderOpens(LEADER, false, 10, 1, 30, ai);
    await at(T);
    expect(chain.sent).toEqual([]);

    // 40 USDC at 2x at 50: about 1.6 contracts; half of that at 50 and 2x is about 20 USDC of margin.
    const seq = chain.leaderOpens(LEADER, true, 40, 2, 50);
    await at(T + 15);
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]).toMatchObject({ kind: "open", owner: USER, signer: "executor", leverageBps: 20_000, acceptableIndex: 51_000_000n });
    expect(Number(chain.sent[0]!.margin) / 1e6).toBeCloseTo((39.92 * 2 * 0.5) / 2, 1);
    const [copy] = await copies();
    expect(copy).toMatchObject({ status: "opening", follow_id: "1", market: "crypto:sol", side: "long" });
    expect(copy!.signal).toMatchObject({ leader: LEADER, change: { kind: "open", side: "long", price: 50 } });

    chain.fill(50.2);
    await at(T + 30);
    expect((await copies())[0]).toMatchObject({ status: "open", entry_price: 50.2 });

    chain.leaderCloses(LEADER, seq, 51);
    await at(T + 45);
    expect(chain.sent[1]).toMatchObject({ kind: "close", owner: USER, seq: 0n });
    chain.fill(51);
    await at(T + 60);
    expect((await copies())[0]).toMatchObject({ status: "closed", close_reason: "leader_close" });
  });

  test("skips a copy once the index has moved past the follow's slippage from the leader's fill", async () => {
    await setup(LEADER);
    await at(T);
    chain.leaderOpens(LEADER, true, 40, 2, 48);
    await at(T + 15);
    expect(chain.sent).toEqual([]);
    expect(await skipped()).toEqual(["the index moved 4.17% from the leader's fill, past your 2% limit"]);
  });

  test("closes out every copy once they are down the loss cap together, and pauses the follow", async () => {
    await setup(LEADER);
    await at(T);
    chain.leaderOpens(LEADER, true, 40, 2, 50);
    await at(T + 15);
    chain.fill(50);
    await at(T + 30);
    // About 0.8 contracts: 10 points down is about -8 USDC, the cap.
    chain.trends = [trend({ index: 39.5 })];
    await at(T + 45);
    expect((await sql`SELECT status, closing_out FROM follows`)[0]).toEqual({ status: "paused", closing_out: true });
    expect(chain.sent.at(-1)).toMatchObject({ kind: "close" });
    chain.fill(39.5);
    await at(T + 60);
    await at(T + 75);
    expect((await sql`SELECT status, closing_out FROM follows`)[0]).toEqual({ status: "paused", closing_out: false });
    expect((await copies())[0]).toMatchObject({ status: "closed", close_reason: "loss_cap" });
  });

  test("copies a paid signals channel's revealed signals while the follower's access lasts", async () => {
    const leader = `signals:${IDENTITY}`;
    await setup(leader, true);
    await sql`INSERT INTO signal_channels (leader, price_usdc, period_days, reveal_delay_sec) VALUES (${IDENTITY}, 5000000, 30, 3600)`;
    let n = 0;
    const post = async (s: Omit<Signal, "leader">) => {
      const signal = { ...s, leader: IDENTITY };
      const commitment = await signalCommitment(IDENTITY, signal);
      const epoch = epochOf(signal.issuedAt);
      const box = await sealSignal(await viewingKey(SECRET, IDENTITY, epoch), signal, commitment);
      n++;
      await sql`INSERT INTO signals (leader, commitment, signature, epoch, iv, ciphertext, issued_at, committed_at, commit_tx, reveal_at)
        VALUES (${IDENTITY}, ${commitment}, ${"s" + n}, ${epoch}, ${box.iv}, ${box.ciphertext}, ${signal.issuedAt}, ${signal.issuedAt}, ${"tx" + n}, ${signal.issuedAt + 3600})`;
    };
    await at(T);
    await post({ kind: "open", market: "crypto:sol", side: "short", marginUsdc: 30, leverage: 2, note: "fading", issuedAt: T + 5, price: 50 });
    await at(T + 15);
    // 30 USDC at 2x at 50 is 1.2 contracts; half at 50 and 2x is 15 USDC.
    expect(chain.sent).toEqual([expect.objectContaining({ kind: "open", margin: 15_000_000n, acceptableIndex: 49_000_000n })]);
    chain.fill(49.9);
    await at(T + 30);
    await post({ kind: "close", market: "crypto:sol", side: "short", marginUsdc: null, leverage: null, note: "", issuedAt: T + 35, price: 49 });
    await at(T + 45);
    expect(chain.sent[1]).toMatchObject({ kind: "close", acceptableIndex: (1n << 64n) - 1n });
  });

  test("without SIGNALS_SECRET a signals follow waits and says why", async () => {
    await setup(`signals:${IDENTITY}`);
    await at(T);
    expect(chain.sent).toEqual([]);
    expect(exec.status.lastError).toContain("no SIGNALS_SECRET");
  });
});
