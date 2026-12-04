import { describe, expect, test } from "bun:test";
import { halfSpreadAt, ladders, lots, needsRequote, pickSeries, type QuoteParams, setsToMint, TICKS, withoutCrossing } from "../src/quote";

const Q: QuoteParams = {
  halfSpread: 0.03,
  levelStep: 0.01,
  levels: 2,
  levelTokens: 20,
  maxSkew: 0.03,
  inventoryLimit: 60,
  expiryWiden: 0.04,
  expiryWidenSec: 3600,
  reportWiden: 0.02,
  reportWidenSec: 30,
  reportIntervalSec: 420,
};
const flat = { up: 100, down: 100, usdc: 1000 };

describe("halfSpreadAt", () => {
  test("is the base spread mid-life, between reports", () => {
    expect(halfSpreadAt(Q, { tau: 50_000, window: 86_400, reportAge: 200 })).toBeCloseTo(0.03, 12);
  });
  test("widens linearly over the last stretch before expiry", () => {
    expect(halfSpreadAt(Q, { tau: 1800, window: 86_400, reportAge: 200 })).toBeCloseTo(0.05, 12);
    expect(halfSpreadAt(Q, { tau: 0, window: 86_400, reportAge: 200 })).toBeCloseTo(0.07, 12);
  });
  test("a short window widens over its last third", () => {
    expect(halfSpreadAt(Q, { tau: 150, window: 900, reportAge: 200 })).toBeCloseTo(0.03 + 0.04 * 0.5, 12);
  });
  test("widens just after a report and when the next one is due", () => {
    expect(halfSpreadAt(Q, { tau: 50_000, window: 86_400, reportAge: 5 })).toBeCloseTo(0.05, 12);
    expect(halfSpreadAt(Q, { tau: 50_000, window: 86_400, reportAge: 400 })).toBeCloseTo(0.05, 12);
    expect(halfSpreadAt(Q, { tau: 50_000, window: 86_400, reportAge: 2000 })).toBeCloseTo(0.05, 12);
  });
});

describe("ladders", () => {
  test("quotes both sides around fair, levels a step apart, in whole lots", () => {
    const { up, down } = ladders(0.6, 0.03, flat, Q);
    expect(up.bids.map((l) => l.tick)).toEqual([570, 560]);
    expect(up.asks.map((l) => l.tick)).toEqual([630, 640]);
    expect(down.bids.map((l) => l.tick)).toEqual([370, 360]);
    expect(down.asks.map((l) => l.tick)).toEqual([430, 440]);
    for (const l of [...up.bids, ...up.asks, ...down.bids, ...down.asks]) {
      expect(l.size).toBe(lots(20));
      expect(l.size % 1000n).toBe(0n);
    }
  });

  test("never sells a complete set below 1 or buys one above 1", () => {
    for (let p = 0.02; p <= 0.98; p += 0.037) {
      for (const inv of [-90, -30, 0, 30, 90]) {
        const { up, down } = ladders(p, 0.011, { up: 100 + Math.max(0, inv), down: 100 + Math.max(0, -inv), usdc: 1000 }, Q);
        if (up.asks[0] && down.asks[0]) expect(up.asks[0].tick + down.asks[0].tick).toBeGreaterThan(TICKS);
        if (up.bids[0] && down.bids[0]) expect(up.bids[0].tick + down.bids[0].tick).toBeLessThan(TICKS);
        for (const l of [...up.bids, ...up.asks, ...down.bids, ...down.asks]) {
          expect(l.tick).toBeGreaterThanOrEqual(1);
          expect(l.tick).toBeLessThanOrEqual(999);
        }
      }
    }
  });

  test("skews against inventory and stops bidding the side it is long past the limit", () => {
    const long = ladders(0.5, 0.03, { up: 130, down: 60, usdc: 1000 }, Q);
    // Net +70 Up: quotes move down 0.03, and no more Up is bought.
    expect(long.up.bids).toEqual([]);
    expect(long.up.asks[0]!.tick).toBe(500);
    expect(long.down.bids[0]!.tick).toBe(500);
    const short = ladders(0.5, 0.03, { up: 60, down: 130, usdc: 1000 }, Q);
    expect(short.down.bids).toEqual([]);
    expect(short.up.bids.length).toBe(2);
  });

  test("asks are limited by tokens held and bids by the USDC budget", () => {
    const { up, down } = ladders(0.5, 0.03, { up: 25, down: 0, usdc: 15 }, Q);
    expect(up.asks.map((l) => Number(l.size) / 1e6)).toEqual([20, 5]);
    expect(down.asks).toEqual([]);
    // 20 tokens at 0.47 cost 9.4; the next level (8.6 at 0.43) no longer fits in 15, nor does Down's first.
    expect(up.bids.length + down.bids.length).toBe(1);
  });

  test("drops levels that would fall outside the tick range", () => {
    const { up, down } = ladders(0.98, 0.03, flat, Q);
    expect(up.asks).toEqual([]);
    expect(down.bids).toEqual([]);
    expect(up.bids.length).toBe(2);
  });
});

describe("needsRequote", () => {
  const want = ladders(0.6, 0.03, flat, Q).up;
  test("leaves matching quotes alone and small drifts too", () => {
    expect(needsRequote(want, want, 10)).toBe(false);
    const moved = ladders(0.605, 0.03, flat, Q).up;
    expect(needsRequote(want, moved, 10)).toBe(false);
  });
  test("re-quotes when fair moved by the threshold, a level vanished, or a fill halved one", () => {
    expect(needsRequote(want, ladders(0.62, 0.03, flat, Q).up, 10)).toBe(true);
    expect(needsRequote({ bids: want.bids.slice(1), asks: want.asks }, want, 10)).toBe(true);
    expect(needsRequote({ bids: [{ tick: want.bids[0]!.tick, size: lots(5) }, want.bids[1]!], asks: want.asks }, want, 10)).toBe(true);
    expect(needsRequote({ bids: [], asks: [] }, want, 10)).toBe(true);
  });
});

describe("pickSeries", () => {
  const base = { window: 86_400, tau: 40_000, opening: 50, reportAge: 100, active: true };
  test("keeps fresh, active series away from expiry and the cap, shorter windows first", () => {
    const picked = pickSeries(
      [
        { ...base, id: 1n, window: 604_800 },
        { ...base, id: 2n },
        { ...base, id: 3n, window: 900, tau: 600 },
        { ...base, id: 4n, tau: 30 },
        { ...base, id: 5n, reportAge: 1000 },
        { ...base, id: 6n, active: false },
        { ...base, id: 7n, opening: 100 },
      ],
      { maxSeries: 10, stopBeforeExpirySec: 60, stalenessLimit: 900 },
    );
    expect(picked.map((s) => s.id)).toEqual([3n, 2n, 1n]);
  });
  test("leaves out a trend whose last report was clamped: the next reports' direction is public until it catches up", () => {
    const picked = pickSeries([{ ...base, id: 1n, catchingUp: true }, { ...base, id: 2n, catchingUp: false }, { ...base, id: 3n }], { maxSeries: 10, stopBeforeExpirySec: 60, stalenessLimit: 900 });
    expect(picked.map((s) => s.id)).toEqual([2n, 3n]);
  });
  test("caps the number of series", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ ...base, id: BigInt(i), tau: 1000 + i }));
    expect(pickSeries(many, { maxSeries: 2, stopBeforeExpirySec: 60, stalenessLimit: 900 }).map((s) => s.id)).toEqual([0n, 1n]);
  });
});

describe("setsToMint", () => {
  test("refills to the target once a side falls below half, within spare USDC", () => {
    expect(setsToMint({ up: 100, down: 100 }, 100, 1000)).toBe(0n);
    expect(setsToMint({ up: 60, down: 100 }, 100, 1000)).toBe(0n);
    expect(setsToMint({ up: 40, down: 100 }, 100, 1000)).toBe(lots(60));
    expect(setsToMint({ up: 0, down: 0 }, 100, 30)).toBe(lots(30));
    expect(setsToMint({ up: 0, down: 0 }, 100, 0.5)).toBe(0n);
  });
});

describe("withoutCrossing", () => {
  test("drops levels a post-only order could not rest at", () => {
    const want = ladders(0.6, 0.03, flat, Q).up; // bids 570, 560; asks 630, 640
    const l = withoutCrossing(want, 635, 565);
    expect(l.bids.map((x) => x.tick)).toEqual([560]);
    expect(l.asks.map((x) => x.tick)).toEqual([640]);
    expect(withoutCrossing(want, null, null)).toEqual(want);
  });
});
