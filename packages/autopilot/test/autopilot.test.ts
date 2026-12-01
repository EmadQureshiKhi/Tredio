import { describe, expect, test } from "bun:test";
import {
  acceptableIndex,
  anchoredLimit,
  anchoredOrder,
  backtest,
  type Candle,
  copyLimit,
  diffHolding,
  evaluate,
  followSettingsSchema,
  holdingsOf,
  leverageBps,
  lots,
  mirror,
  openPnl,
  openTerms,
  positionsToClose,
  REFUND_REASONS,
  type Rule,
  ruleSchema,
  type RuleState,
  stats,
  withFollowDefaults,
} from "../src";

const rule: Rule = ruleSchema.parse({
  name: "SOL attention breakout",
  trend: "crypto:sol",
  entry: { attentionChangePct: 30, windowMin: 60, side: "long", smartMoney: "buying" },
  size: { marginUsdc: 50, leverage: 2 },
  exits: { stopLossPct: 5, takeProfitPct: 10 },
  limits: { maxPositionUsdc: 200, maxDailyLossUsdc: 20, cooldownMin: 30 },
});
const flat: RuleState = { position: null, realizedTodayUsdc: 0, lastExitAt: null, killed: false };
const T = 1_800_000_000;
// Index 40 an hour ago, 55 now: +37.5%.
const rising = [
  { t: T - 7200, v: 40 },
  { t: T - 3600, v: 40 },
  { t: T - 60, v: 55 },
];

describe("rules", () => {
  test("validates stops against liquidation and sizes against the cap", () => {
    const bad = ruleSchema.safeParse({ ...rule, size: { marginUsdc: 150, leverage: 3 }, exits: { stopLossPct: 40, takeProfitPct: 10 } });
    expect(bad.success).toBe(false);
    const messages = bad.error!.issues.map((i) => i.message).join(" | ");
    expect(messages).toContain("beyond liquidation");
    expect(messages).toContain("above the maximum position");
    expect(ruleSchema.safeParse({ ...rule, entry: { ...rule.entry, attentionChangePct: 0 } }).success).toBe(false);
  });

  test("trades a trend's own perp at up to the program's 3x", () => {
    expect(ruleSchema.safeParse({ ...rule, size: { marginUsdc: 50, leverage: 3 }, limits: { ...rule.limits, maxPositionUsdc: 150 } }).success).toBe(true);
    const over = ruleSchema.safeParse({ ...rule, size: { marginUsdc: 10, leverage: 3.5 } });
    expect(over.success).toBe(false);
    expect(over.error!.issues[0]!.path).toEqual(["size", "leverage"]);
    expect(ruleSchema.safeParse({ ...rule, trend: "Crypto:SOL" }).success).toBe(false);
    // A rule names no other market: the trend is what it trades.
    expect(ruleSchema.parse({ ...rule, market: "BTC" })).not.toHaveProperty("market");
  });
});

describe("evaluate", () => {
  test("opens when attention and smart money agree, sized by margin and leverage", () => {
    const d = evaluate(rule, flat, { now: T, price: 50, attention: rising, netflowUsd: 250_000 });
    expect(d).toMatchObject({ action: "open", side: "long", marginUsdc: 50, leverage: 2, notionalUsdc: 100, size: 2 });
    if (d.action === "open") expect(d.signal.attentionChangePct).toBeCloseTo(37.5);
  });

  test.each([
    [{ ...flat, killed: true }, 250_000, rising, "paused"],
    [{ ...flat, realizedTodayUsdc: -20 }, 250_000, rising, "daily loss limit reached"],
    [{ ...flat, lastExitAt: T - 600 }, 250_000, rising, "cooling down after the last trade"],
    [flat, -1, rising, "smart money is not buying"],
    [flat, null, rising, "no smart-money reading"],
    [flat, 250_000, [{ t: T - 60, v: 55 }], "not enough attention history yet"],
    [flat, 250_000, [{ t: T - 3600, v: 50 }, { t: T - 60, v: 55 }], "attention +10% vs +30% needed"],
  ] as const)("waits: %o", (state, netflow, attention, reason) => {
    expect(evaluate(rule, state as RuleState, { now: T, price: 50, attention, netflowUsd: netflow })).toEqual({ action: "wait", reason });
  });

  test("falling-attention rules fire on a drop", () => {
    const short = ruleSchema.parse({ ...rule, entry: { ...rule.entry, attentionChangePct: -20, side: "short", smartMoney: "any" } });
    const falling = [
      { t: T - 3600, v: 50 },
      { t: T - 60, v: 35 },
    ];
    expect(evaluate(short, flat, { now: T, price: 100, attention: falling, netflowUsd: null }).action).toBe("open");
    expect(evaluate(short, flat, { now: T, price: 100, attention: rising, netflowUsd: null }).action).toBe("wait");
  });

  test("closes on stop, take-profit, time limit or pause, and holds otherwise", () => {
    const open: RuleState = { ...flat, position: { side: "long", entryPrice: 100, size: 1, marginUsdc: 50, leverage: 2, openedAt: T - 600 } };
    const at = (price: number, s: RuleState = open, now = T) => evaluate(rule, s, { now, price, attention: rising, netflowUsd: 1 });
    expect(at(95)).toMatchObject({ action: "close", reason: "stop" });
    expect(at(110)).toMatchObject({ action: "close", reason: "take_profit" });
    expect(at(103)).toMatchObject({ action: "hold", reason: "index +3.0% from entry" });
    expect(at(103, { ...open, killed: true })).toMatchObject({ action: "close", reason: "kill" });
    const timed = ruleSchema.parse({ ...rule, exits: { ...rule.exits, maxHoldMin: 5 } });
    expect(evaluate(timed, open, { now: T, price: 101, attention: rising, netflowUsd: 1 })).toMatchObject({ action: "close", reason: "max_hold" });
    // A short gains when the price falls.
    const short: RuleState = { ...flat, position: { ...open.position!, side: "short" } };
    expect(at(90, short)).toMatchObject({ action: "close", reason: "take_profit" });
  });

  test("caps the position at the rule's maximum", () => {
    const capped = ruleSchema.parse({ ...rule, size: { marginUsdc: 50, leverage: 2 }, limits: { ...rule.limits, maxPositionUsdc: 100 } });
    const d = evaluate(capped, flat, { now: T, price: 50, attention: rising, netflowUsd: 1 });
    expect(d).toMatchObject({ action: "open", notionalUsdc: 100, marginUsdc: 50, size: 2 });
  });
});

describe("backtest", () => {
  const anyMoney = ruleSchema.parse({ ...rule, entry: { ...rule.entry, smartMoney: "any" }, limits: { ...rule.limits, cooldownMin: 0 } });
  const candles = (closes: number[], extremes: Partial<Record<number, { h?: number; l?: number }>> = {}): Candle[] =>
    closes.map((c, i) => ({ t: T + i * 300, o: c, h: extremes[i]?.h ?? c, l: extremes[i]?.l ?? c, c }));
  const attention = [
    { t: T - 7200, v: 40 },
    { t: T + 100, v: 60 },
  ];

  test("enters on the signal and takes profit inside a candle", () => {
    const patient = ruleSchema.parse({ ...anyMoney, limits: { ...anyMoney.limits, cooldownMin: 60 } });
    const r = backtest({ rule: patient, candles: candles([100, 100, 104, 108], { 3: { h: 111 } }), resolutionSec: 300, attention, netflow: [], feeBps: 0, slippageBps: 0 });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ side: "long", entryPrice: 100, reason: "take_profit" });
    expect(r.trades[0]!.exitPrice).toBeCloseTo(110);
    // 100 USDC notional, +10%.
    expect(r.trades[0]!.pnlUsdc).toBeCloseTo(10);
    expect(r.stats).toMatchObject({ trades: 1, wins: 1, winRate: 1 });
  });

  test("assumes the stop first when a candle touched both", () => {
    const r = backtest({ rule: anyMoney, candles: candles([100, 100], { 1: { h: 120, l: 90 } }), resolutionSec: 300, attention, netflow: [], feeBps: 0, slippageBps: 0 });
    expect(r.trades[0]).toMatchObject({ reason: "stop", exitPrice: 95 });
    expect(r.trades[0]!.pnlUsdc).toBeCloseTo(-5);
  });

  test("charges fees and slippage on both fills", () => {
    const r = backtest({ rule: anyMoney, candles: candles([100, 100], { 1: { h: 111 } }), resolutionSec: 300, attention, netflow: [], feeBps: 5, slippageBps: 10 });
    const t = r.trades[0]!;
    expect(t.entryPrice).toBeCloseTo(100.1);
    expect(t.exitPrice).toBeCloseTo(100.1 * 1.1 * 0.999);
    expect(t.feesUsdc).toBeGreaterThan(0.1);
    expect(t.pnlUsdc).toBeLessThan(10);
  });

  test("stops opening for the day at the loss limit, then resumes the next day", () => {
    const tight = ruleSchema.parse({ ...anyMoney, limits: { ...anyMoney.limits, maxDailyLossUsdc: 4 } });
    // Every candle dips 6%: each trade stops out for -5.
    const dips = Array.from({ length: 8 }, (_, i) => ({ t: T + i * 300, o: 100, h: 100, l: 94, c: 100 }));
    const r = backtest({ rule: tight, candles: dips, resolutionSec: 300, attention, netflow: [], feeBps: 0, slippageBps: 0 });
    expect(r.trades.filter((t) => t.reason === "stop")).toHaveLength(1);
    // The next day attention jumps again, and the limit has reset.
    const nextDay = [...dips, ...Array.from({ length: 3 }, (_, i) => ({ t: T + 86_400 + i * 300, o: 100, h: 100, l: 94, c: 100 }))];
    const twoDays = [...attention, { t: T + 82_000, v: 40 }, { t: T + 86_000, v: 60 }];
    expect(backtest({ rule: tight, candles: nextDay, resolutionSec: 300, attention: twoDays, netflow: [], feeBps: 0, slippageBps: 0 }).trades.filter((t) => t.reason === "stop")).toHaveLength(2);
  });

  test("re-enters after the cooldown while the signal holds", () => {
    const r = backtest({ rule: anyMoney, candles: candles([100, 100, 104, 108], { 3: { h: 111 } }), resolutionSec: 300, attention, netflow: [], feeBps: 0, slippageBps: 0 });
    expect(r.trades.map((t) => t.reason)).toEqual(["take_profit", "end_of_data"]);
    expect(r.warnings).toContain("a position was still open at the end and is closed at the last price");
  });

  test("reports data gaps", () => {
    const r = backtest({ rule, candles: candles([100, 101]), resolutionSec: 300, attention: [], netflow: [], feeBps: 0, slippageBps: 0 });
    expect(r.trades).toHaveLength(0);
    expect(r.warnings).toEqual(["the trend has no attention history in this period", "no smart-money history, so the rule never fires in the backtest"]);
    expect(backtest({ rule, candles: [], resolutionSec: 300, attention, netflow: [], feeBps: 0, slippageBps: 0 }).warnings).toEqual(["no index history for this trend"]);
  });
});

describe("stats", () => {
  test("win rate, profit factor and drawdown", () => {
    const t = (closedAt: number, pnl: number) => ({ side: "long" as const, openedAt: 0, closedAt, entryPrice: 1, exitPrice: 1, size: 1, marginUsdc: 10, pnlUsdc: pnl, feesUsdc: 0, reason: "x" });
    const s = stats([t(1, 10), t(2, -4), t(3, -8), t(4, 5)]);
    expect(s).toMatchObject({ trades: 4, wins: 2, losses: 2, winRate: 0.5, pnlUsdc: 3, maxDrawdownUsdc: 12, bestUsdc: 10, worstUsdc: -8 });
    expect(s.profitFactor).toBeCloseTo(15 / 12);
    expect(s.returnOnMarginPct).toBeCloseTo(7.5);
    expect(stats([]).winRate).toBe(0);
  });
});


describe("copy-trading", () => {
  const follow = followSettingsSchema.parse({ mode: "ratio", ratio: 0.5, maxMarginUsdc: 100, maxLeverage: 3, maxDailyLossUsdc: 50, maxSlippagePct: 2, maxOpenLossUsdc: 30 });
  const at = (price: number, realizedTodayUsdc = 0, openPnlUsdc = 0, maxLeverage = 3) => ({ price, realizedTodayUsdc, openPnlUsdc, maxLeverage });
  const SOL = "crypto:sol";

  test("diffs a leader's holding in a trend into opens, increases, decreases, closes and flips", () => {
    const long = (size: number) => ({ side: "long" as const, size, marginUsdc: size * 20 });
    expect(diffHolding(SOL, null, long(1), 40)).toEqual([{ kind: "open", market: SOL, side: "long", size: 1, leverage: 2 }]);
    expect(diffHolding(SOL, long(1), long(1.5), 40)).toEqual([{ kind: "increase", market: SOL, side: "long", size: 0.5, leverage: 2 }]);
    expect(diffHolding(SOL, long(2), long(0.5), 40)).toEqual([{ kind: "decrease", market: SOL, side: "long", fraction: 0.75 }]);
    expect(diffHolding(SOL, long(1), null, 40)).toEqual([{ kind: "close", market: SOL, side: "long" }]);
    expect(diffHolding(SOL, long(1), { side: "short", size: 1, marginUsdc: 50 }, 40).map((c) => c.kind)).toEqual(["close", "open"]);
    expect(diffHolding(SOL, long(1), long(1), 40)).toEqual([]);
  });

  test("carries the leader's fill: the entry of an opening, and the index an increase added at", () => {
    const at40 = { side: "long" as const, size: 10, marginUsdc: 200, entryPrice: 40 };
    expect(diffHolding(SOL, null, at40, 41)).toEqual([{ kind: "open", market: SOL, side: "long", size: 10, leverage: 2.05, price: 40 }]);
    // 10 at 40, then 30 at an average of 42: the 20 added filled at 43.
    const [inc] = diffHolding(SOL, at40, { ...at40, size: 30, entryPrice: 42 }, 43);
    expect(inc).toMatchObject({ kind: "increase", size: 20 });
    expect(inc!.kind === "increase" && inc!.price).toBeCloseTo(43);
    expect(diffHolding(SOL, { ...at40, entryPrice: null }, { ...at40, size: 30, entryPrice: 42 }, 43)[0]).not.toHaveProperty("price");
  });

  test("adds a leader's positions up per trend, netting both sides to the larger", () => {
    const h = holdingsOf([
      { market: SOL, side: "long", size: 10, marginUsdc: 100, entryPrice: 40 },
      { market: SOL, side: "long", size: 30, marginUsdc: 300, entryPrice: 44 },
      { market: SOL, side: "short", size: 20, marginUsdc: 150, entryPrice: 45 },
      { market: "topic:ai", side: "short", size: 5, marginUsdc: 50, entryPrice: null },
      { market: "topic:flat", side: "long", size: 5, marginUsdc: 50, entryPrice: 10 },
      { market: "topic:flat", side: "short", size: 5, marginUsdc: 50, entryPrice: 10 },
    ]);
    expect(h.get(SOL)).toEqual({ side: "long", size: 20, marginUsdc: 200, entryPrice: 43 });
    expect(h.get("topic:ai")).toEqual({ side: "short", size: 5, marginUsdc: 50, entryPrice: null });
    expect(h.has("topic:flat")).toBe(false);
  });

  test("sizes by ratio, caps leverage at 3x and margin, and mirrors reductions proportionally", () => {
    const open = mirror({ kind: "open", market: SOL, side: "long", size: 20, leverage: 5 }, follow, null, at(50));
    // Half the leader's 20 contracts at 50 is 500 notional; at 3x that is 166.7 margin, capped at 100.
    expect(open).toMatchObject({ action: "open", side: "long", leverage: 3, marginUsdc: 100 });
    if (open.action === "open") {
      expect(open.size).toBeCloseTo(6);
      expect(open.worstPrice).toBeCloseTo(51);
    }
    const held = { side: "long" as const, size: 6, marginUsdc: 95 };
    expect(mirror({ kind: "increase", market: SOL, side: "long", size: 2, leverage: 3 }, follow, held, at(50))).toMatchObject({ action: "open", marginUsdc: 5 });
    expect(mirror({ kind: "decrease", market: SOL, side: "long", fraction: 0.25 }, follow, held, at(50))).toEqual({ action: "reduce", market: SOL, side: "long", size: 1.5 });
    expect(mirror({ kind: "close", market: SOL, side: "long" }, follow, null, at(50))).toMatchObject({ action: "skip" });
    const fixed = { ...follow, mode: "fixed" as const, fixedMarginUsdc: 20 };
    expect(mirror({ kind: "open", market: SOL, side: "short", size: 9, leverage: 2 }, fixed, null, at(50))).toMatchObject({ action: "open", marginUsdc: 20, size: 0.8 });
    expect(mirror({ kind: "increase", market: SOL, side: "short", size: 9, leverage: 2 }, fixed, { side: "short", size: 0.8, marginUsdc: 20 }, at(50))).toMatchObject({ action: "skip", reason: "fixed size copies openings only" });
    expect(mirror({ kind: "open", market: "Not A Trend", side: "long", size: 1, leverage: 1 }, follow, null, at(50))).toMatchObject({ action: "skip", reason: "Not A Trend is not a trend identifier" });
  });

  test("holds each copied opening to the follow's slippage from the leader's fill and the index", () => {
    const limit = (side: "long" | "short", mark: number, fill: number | undefined, pct: number) => copyLimit(side, mark, fill, pct) as { worstPrice: number };
    expect(limit("long", 40.2, 40, 2).worstPrice).toBeCloseTo(40.8);
    expect(limit("long", 39, 40, 2).worstPrice).toBeCloseTo(39.78);
    expect(limit("long", 40, 44, 2).worstPrice).toBeCloseTo(40.8);
    expect(limit("short", 39.9, 40, 2).worstPrice).toBeCloseTo(39.2);
    expect(limit("short", 40, undefined, 2).worstPrice).toBeCloseTo(39.2);
    expect(copyLimit("long", 41, 40, 2)).toEqual({ skip: "the index moved 2.50% from the leader's fill, past your 2% limit" });
    expect(copyLimit("short", 39, 40, 2)).toEqual({ skip: "the index moved 2.50% from the leader's fill, past your 2% limit" });
    // Follows stored with more than the most a copy may take are held to 5%.
    expect(limit("long", 40, undefined, 9).worstPrice).toBeCloseTo(42);
    // Closes never wait on a limit: the follower is not left holding the leader's exit.
    expect(mirror({ kind: "close", market: SOL, side: "long" }, follow, { side: "long", size: 1, marginUsdc: 10 }, at(10))).toMatchObject({ action: "reduce", size: 1 });
  });

  test("open losses count against the daily limit, and the loss cap stops new copies", () => {
    const opening = { kind: "open" as const, market: SOL, side: "long" as const, size: 2, leverage: 3 };
    expect(mirror(opening, follow, null, at(50, -50))).toEqual({ action: "skip", market: SOL, reason: "daily loss limit reached" });
    expect(mirror(opening, follow, null, at(50, -25, -25))).toEqual({ action: "skip", market: SOL, reason: "daily loss limit reached" });
    expect(mirror(opening, follow, null, at(50, 0, -30))).toEqual({ action: "skip", market: SOL, reason: "open copies are at the loss cap" });
    expect(mirror(opening, follow, null, at(50, -10, -10))).toMatchObject({ action: "open" });
    expect(mirror(opening, follow, { side: "short", size: 1, marginUsdc: 10 }, at(50))).toEqual({ action: "skip", market: SOL, reason: "the follower holds the opposite side" });
    expect(mirror(opening, follow, { side: "long", size: 1, marginUsdc: 100 }, at(50))).toEqual({ action: "skip", market: SOL, reason: "position cap reached" });
    const positions = [
      { market: SOL, side: "long" as const, size: 2, entryPrice: 50 },
      { market: "topic:ai", side: "short" as const, size: 1, entryPrice: 30 },
      { market: "topic:x", side: "long" as const, size: 5, entryPrice: null },
    ];
    expect(openPnl(positions, new Map([[SOL, 45], ["topic:ai", 32], ["topic:x", 10]]))).toBeCloseTo(-12);
    expect(openPnl(positions, new Map([[SOL, 45]]))).toBeCloseTo(-10);
  });

  test("settings: 3x at most, slippage up to 5%, and the defaults a row may leave out", () => {
    const parsed = followSettingsSchema.parse({ mode: "ratio", maxMarginUsdc: 50, maxDailyLossUsdc: 25 });
    expect(parsed).toMatchObject({ ratio: 1, maxLeverage: 3, maxSlippagePct: 2, maxOpenLossUsdc: 25 });
    expect(followSettingsSchema.safeParse({ ...parsed, maxLeverage: 5 }).success).toBe(false);
    expect(followSettingsSchema.safeParse({ ...parsed, maxSlippagePct: 5 }).success).toBe(true);
    expect(followSettingsSchema.safeParse({ ...parsed, maxSlippagePct: 5.5 }).success).toBe(false);
    expect(followSettingsSchema.safeParse({ ...parsed, maxSlippagePct: 0.01 }).success).toBe(false);
    expect(followSettingsSchema.safeParse({ ...parsed, maxOpenLossUsdc: 0 }).success).toBe(false);
    expect(followSettingsSchema.safeParse({ ...parsed, mode: "fixed", fixedMarginUsdc: 0 }).success).toBe(false);
    expect(withFollowDefaults({ mode: "fixed", ratio: 1, fixedMarginUsdc: 20, maxMarginUsdc: 50, maxLeverage: 2, maxDailyLossUsdc: 15 })).toMatchObject({ maxSlippagePct: 2, maxOpenLossUsdc: 15 });
  });
});

describe("perps", () => {
  test("open terms match the program's vectors", () => {
    // programs/tredio perps.rs: open_terms(100 USDC, 3x, 50 points) = net 99.700897, fee 0.299103.
    const t = openTerms(100, 3, 50);
    expect(t.netMarginUsdc).toBeCloseTo(99.700897, 5);
    expect(t.feeUsdc).toBeCloseTo(0.299103, 5);
    expect(t.notionalUsdc).toBeCloseTo(299.102691, 4);
    expect(t.size).toBeCloseTo(5.98205382, 6);
    expect(openTerms(100, 1, 50).netMarginUsdc).toBeCloseTo(99.900099, 5);
    expect(leverageBps(2.75)).toBe(27_500);
    expect(leverageBps(4)).toBe(30_000);
    expect(leverageBps(0.5)).toBe(10_000);
  });

  test("acceptable indexes: opening a long and closing a short are ceilings, the others floors", () => {
    expect(acceptableIndex("open", "long", 40, 2)).toBeCloseTo(40.8);
    expect(acceptableIndex("open", "short", 40, 2)).toBeCloseTo(39.2);
    expect(acceptableIndex("close", "long", 40, 2)).toBeCloseTo(39.2);
    expect(acceptableIndex("close", "short", 40, 2)).toBeCloseTo(40.8);
    // An exit can go unbounded, so a refusal never leaves the position open.
    expect(acceptableIndex("close", "long", 40, null)).toBe(0);
    expect(acceptableIndex("close", "short", 40, null)).toBe(Number.POSITIVE_INFINITY);
    expect(Object.keys(REFUND_REASONS)).toHaveLength(7);
  });

  test("a reduction closes whole positions, newest first, never more than asked", () => {
    const ps = [
      { id: 1, size: 4 },
      { id: 2, size: 2 },
      { id: 3, size: 3 },
    ];
    expect(positionsToClose(ps, 9).map((p) => p.id)).toEqual([3, 2, 1]);
    expect(positionsToClose(ps, 5).map((p) => p.id)).toEqual([3, 2]);
    expect(positionsToClose(ps, 2.5).map((p) => p.id)).toEqual([2]);
    expect(positionsToClose(ps, 1)).toEqual([]);
  });
});

describe("book", () => {
  test("anchored limits match the program's vectors", () => {
    // programs/tredio book.rs anchored_limits_match_the_vectors.
    expect(anchoredLimit("buy", 500_000, 999)).toBe(600);
    expect(anchoredLimit("buy", 500_000, 580)).toBe(580);
    expect(anchoredLimit("sell", 500_000, 1)).toBe(400);
    expect(anchoredLimit("sell", 500_500, 1)).toBe(401);
    expect(anchoredLimit("sell", 50_000, 1)).toBe(1);
    expect(anchoredLimit("buy", 950_000, 999)).toBe(999);
  });

  test("an anchored taker order prices each side inside the band, in whole lots", () => {
    expect(anchoredOrder({ side: "up", dir: "buy", fairUp: 0.39, tokens: 5 })).toEqual({ side: 0, dir: 0, tick: 490, size: 5_000_000n, tif: 2 });
    expect(anchoredOrder({ side: "down", dir: "sell", fairUp: 0.39, tokens: 1.23456 })).toEqual({ side: 1, dir: 1, tick: 510, size: 1_234_000n, tif: 2 });
    expect(anchoredOrder({ side: "up", dir: "buy", fairUp: 0.39, tokens: 5, limitTick: 450, tif: "postOnly" })).toMatchObject({ tick: 450, tif: 1 });
    expect(anchoredOrder({ side: "up", dir: "buy", fairUp: 0.5, tokens: 0.0004 })).toBeNull();
    expect(lots(0.0019)).toBe(1_000n);
  });
});
