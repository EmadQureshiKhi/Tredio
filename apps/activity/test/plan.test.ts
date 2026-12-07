import { describe, expect, test } from "bun:test";
import { PAUSE } from "@tredio/sdk";
import { anchorTick, coinsSellable, isAwake, nextAction, nextDelaySec, type SeriesView, type State, takeable, tradeSize, type TrendView, untilSec, weighted } from "../src/plan";

/** A repeatable random sequence. */
const seq = (...xs: number[]) => {
  let i = 0;
  return () => xs[i++ % xs.length]!;
};
const series = (o: Partial<SeriesView> = {}): SeriesView => ({
  id: 7n,
  fairUp: 0.5,
  move: 1,
  up: { bestAsk: { tick: 540, tokens: 30 }, bestBid: { tick: 460, tokens: 30 } },
  down: { bestAsk: { tick: 540, tokens: 30 }, bestBid: { tick: 460, tokens: 30 } },
  ...o,
});
const trend = (o: Partial<TrendView> = {}): TrendView => ({ number: 1, slot: 0, index: 50, tradable: true, series: series(), coin: true, ...o });
const state = (o: Partial<State> = {}): State => ({ nowSec: 1_000_000, usdc: 100, capLeft: 100, trends: [trend()], holdings: [], coins: [], perps: [], paused: 0, ...o });
const Z = { minTradeUsdc: 2, maxTradeUsdc: 20, faucetBelow: 20 };

describe("schedule", () => {
  test("personas act between 08:00 and midnight local time", () => {
    const at = (h: number) => h * 3600;
    expect(isAwake(0, at(7))).toBe(false);
    expect(isAwake(0, at(8))).toBe(true);
    expect(isAwake(0, at(23.9))).toBe(true);
    expect(isAwake(9, at(23))).toBe(true); // 08:00 in UTC+9
    expect(isAwake(-5, at(3))).toBe(true); // 22:00 the evening before in UTC-5
    expect(isAwake(-5, at(12))).toBe(false); // 07:00 in UTC-5
  });

  test("delays are exponential around the mean, with a floor", () => {
    expect(nextDelaySec(86_400, () => 0.5, 5)).toBe(5);
    expect(nextDelaySec(1440, () => 1 - Math.exp(-1), 0)).toBeCloseTo(60, 9);
    const rng = seq(0.1, 0.3, 0.5, 0.7, 0.9, 0.05, 0.95, 0.42);
    const mean = Array.from({ length: 8000 }, () => nextDelaySec(1440, rng, 0)).reduce((a, b) => a + b, 0) / 8000;
    expect(mean).toBeGreaterThan(45);
    expect(mean).toBeLessThan(75);
  });

  test("the end date covers the whole UTC day, a timestamp is exact", () => {
    expect(untilSec("2026-12-31")).toBe(Date.parse("2026-12-31T23:59:59Z") / 1000);
    expect(untilSec("2026-12-31T12:00:00Z")).toBe(Date.parse("2026-12-31T12:00:00Z") / 1000);
    expect(() => untilSec("soon")).toThrow();
  });

  test("weighted picks follow the weights and skip zero ones", () => {
    expect(weighted([["a", 0], ["b", 1]] as const, () => 0)).toBe("b");
    expect(weighted([["a", 1], ["b", 3]] as const, () => 0.2)).toBe("a");
    expect(weighted([["a", 1], ["b", 3]] as const, () => 0.3)).toBe("b");
    expect(weighted([["a", 0]] as const, () => 0.5)).toBeNull();
  });
});

describe("sizing", () => {
  test("stays within the range, the balance and what is left of the cap", () => {
    expect(tradeSize({ usdc: 100, capLeft: 100 }, Z, () => 0.5)).toBe(11);
    expect(tradeSize({ usdc: 6.3, capLeft: 100 }, Z, () => 0.99)).toBe(6);
    expect(tradeSize({ usdc: 100, capLeft: 3.7 }, Z, () => 0.99)).toBe(3.5);
    expect(tradeSize({ usdc: 100, capLeft: 1 }, Z, () => 0.99)).toBe(0);
  });

  test("anchored limits match the program's vectors", () => {
    expect(anchorTick(true, 0.5)).toBe(600);
    expect(anchorTick(false, 0.5)).toBe(400);
    expect(anchorTick(false, 0.5005)).toBe(401);
    expect(anchorTick(false, 0.05)).toBe(1);
    expect(anchorTick(true, 0.95)).toBe(999);
  });

  test("takes the best order only inside the anchor, sized to the budget and the order", () => {
    expect(takeable(series(), "up", true, 10.8)).toEqual({ tick: 540, tokens: 20 });
    expect(takeable(series(), "up", true, 100)).toEqual({ tick: 540, tokens: 30 });
    expect(takeable(series({ fairUp: 0.4 }), "up", true, 10)).toBeNull(); // 0.54 > 0.40 + 0.10
    expect(takeable(series({ fairUp: 0.6 }), "down", false, 5)).toEqual({ tick: 460, tokens: 5 }); // Down is worth 0.40: a sell fills down to 0.30
    expect(takeable(series({ fairUp: 0.55 }), "up", false, 5)).toEqual({ tick: 460, tokens: 5 }); // a sell fills down to 0.45
    expect(takeable(series({ fairUp: 0.6 }), "up", false, 5)).toBeNull(); // 0.46 < 0.60 - 0.10
    expect(takeable(series({ up: { bestAsk: null, bestBid: null } }), "up", true, 5)).toBeNull();
  });
});

describe("nextAction", () => {
  test("draws from the faucet first, then redeems settled series", () => {
    expect(nextAction("momentum", state({ usdc: 5 }), Z, Math.random)).toEqual({ kind: "faucet" });
    const settled = { series: 3n, trading: false, settled: true, up: 4, down: 0 };
    expect(nextAction("momentum", state({ holdings: [settled] }), Z, Math.random)).toEqual({ kind: "redeem", series: 3n, up: 4, down: 0 });
  });

  test("never spends once the cap is used up, but may still sell and close", () => {
    const rng = seq(0.11, 0.53, 0.97, 0.31, 0.77, 0.02, 0.64);
    const held = { series: 7n, trading: true, settled: false, up: 10, down: 0 };
    for (let i = 0; i < 300; i++) {
      const a = nextAction("swing", state({ capLeft: 0.5, holdings: [held], coins: [{ trend: 1, coins: 50, price: 0.01 }] }), Z, rng);
      if (a) expect(["sell", "coinSell", "perpClose"]).toContain(a.kind);
    }
  });

  test("sells coins only within the daily cap left, which a session's coin sale counts", () => {
    const rng = seq(0.11, 0.53, 0.97, 0.31, 0.77, 0.02, 0.64, 0.45);
    const coin = (price: number | null) => ({ trend: 1, coins: 50, price });
    // The cap is used up: no coin sale (the program would answer DailyCapReached), and nothing else spends.
    for (let i = 0; i < 300; i++) expect(nextAction("coins", state({ capLeft: 0, coins: [coin(0.2)] }), Z, rng)?.kind ?? "none").not.toBe("coinSell");
    // 1 USDC left at 0.1 a coin: at most 10 coins.
    let sold = 0;
    for (let i = 0; i < 300; i++) {
      const a = nextAction("coins", state({ capLeft: 1, usdc: 30, coins: [coin(0.1)] }), Z, rng);
      if (a?.kind === "coinSell") (sold++, expect(a.coins).toBeLessThanOrEqual(10));
    }
    expect(sold).toBeGreaterThan(0);
    // A coin whose curve was not read is not sold.
    for (let i = 0; i < 300; i++) expect(nextAction("coins", state({ coins: [coin(null)] }), Z, rng)?.kind ?? "none").not.toBe("coinSell");
    expect(coinsSellable(coin(0.2), 3)).toBe(15);
    // Worth under a cent, or a coin with no price: nothing to sell (the program would answer ZeroAmount).
    expect(coinsSellable(coin(0.0001), 100)).toBe(0);
    expect(coinsSellable(coin(0), 100)).toBe(0);
    expect(coinsSellable({ trend: 1, coins: 0.002, price: 1 }, 100)).toBe(0);
  });

  test("while areas are paused, it chooses nothing they stop", () => {
    const rng = seq(0.11, 0.53, 0.97, 0.31, 0.77, 0.02, 0.64, 0.45);
    const held = { series: 7n, trading: true, settled: false, up: 10, down: 0 };
    const open = { seq: 1n, trend: 1, state: 1, isLong: true, openedAt: 0 };
    const all = PAUSE.SERIES | PAUSE.BOOK | PAUSE.PERPS;
    for (const style of ["momentum", "contrarian", "perps", "coins", "swing"] as const) {
      for (let i = 0; i < 200; i++) {
        const a = nextAction(style, state({ paused: all, holdings: [held], coins: [{ trend: 1, coins: 50, price: 0.01 }], perps: [open] }), Z, rng);
        // A coin sale and a perp close are never paused, so something is still chosen.
        expect(["coinSell", "perpClose"]).toContain(a?.kind ?? "none");
      }
    }
    // The book alone: sets and coins still trade, orders do not.
    for (let i = 0; i < 300; i++) expect(["buy", "sell"]).not.toContain(nextAction("swing", state({ paused: PAUSE.BOOK, holdings: [held] }), Z, rng)?.kind ?? "none");
  });

  test("leaves stale trends alone", () => {
    expect(nextAction("momentum", state({ trends: [trend({ tradable: false })] }), Z, Math.random)).toBeNull();
  });

  test("buys within the anchor, on the persona's side, and the trade fits the budget", () => {
    // momentum with the index up since the open: Up.
    const a = nextAction("momentum", state(), Z, seq(0.3, 0.5, 0.5, 0.1));
    expect(a).toMatchObject({ kind: "buy", side: "up", tick: 540 });
    if (a?.kind === "buy") expect(a.tokens * 0.54).toBeLessThanOrEqual(11.0001);
  });

  test("perp requests carry a bounded acceptable index and only one is pending at a time", () => {
    const rng = seq(0.6, 0.2, 0.5, 0.5, 0.5);
    for (let i = 0; i < 200; i++) {
      const a = nextAction("perps", state({ trends: [trend({ index: 99, series: null, coin: false })] }), Z, rng);
      if (a?.kind === "perpOpen") {
        expect(a.acceptableIndex).toBeLessThanOrEqual(100);
        expect(a.acceptableIndex).toBeGreaterThanOrEqual(0);
        expect(a.margin).toBeGreaterThanOrEqual(2);
      }
    }
    const pending = { seq: 0n, trend: 1, state: 0, isLong: true, openedAt: 0 };
    for (let i = 0; i < 200; i++) expect(nextAction("perps", state({ perps: [pending] }), Z, rng)?.kind).not.toBe("perpOpen");
  });

  test("closes only open perps held long enough", () => {
    const young = { seq: 1n, trend: 1, state: 1, isLong: false, openedAt: 1_000_000 - 60 };
    const old = { ...young, seq: 2n, openedAt: 1_000_000 - 3600 };
    const rng = seq(0.9, 0.4, 0.1, 0.7);
    const kinds = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const a = nextAction("perps", state({ perps: [young, old], capLeft: 0 }), Z, rng);
      if (a?.kind === "perpClose") {
        expect(a.perp.seq).toBe(2n);
        expect(a.acceptableIndex).toBe(100);
      }
      if (a) kinds.add(a.kind);
    }
    expect(kinds.has("perpClose")).toBe(true);
  });
});
