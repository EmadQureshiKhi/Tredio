import { describe, expect, test } from "bun:test";
import { changeSince, compareSentence, rebased, sharedStart } from "../src/features/trend/market";

describe("attention next to price", () => {
  const series = [
    { t: 100, v: 50 },
    { t: 200, v: 55 },
    { t: 300, v: 60 },
  ];

  test("both series rebase to percent change from the window's first point", () => {
    expect(rebased(series, 150)).toEqual([
      { t: 200, v: 0 },
      { t: 300, v: (60 / 55 - 1) * 100 },
    ]);
    expect(rebased(series, 400)).toEqual([]);
    expect(rebased([{ t: 1, v: 0 }, { t: 2, v: 5 }], 0)).toEqual([]);
  });

  test("change over a window starts at the last point before it, or the first for a younger series", () => {
    expect(changeSince(series, 250)).toBeCloseTo((60 / 55 - 1) * 100, 10);
    expect(changeSince(series, 0)).toBeCloseTo(20, 10);
    expect(changeSince([{ t: 1, v: 5 }], 0)).toBeNull();
  });

  test("one plain sentence, with steady thresholds per series", () => {
    expect(compareSentence("24h", 12.44, -1.31, "NVDA")).toBe("Over the last day, attention rose 12.4% while the NVDA price fell 1.3%.");
    expect(compareSentence("7d", -1.5, 0.2, "SOL")).toBe("Over the last week, attention and the SOL price both held steady.");
    expect(compareSentence("7d", 30, 0.3, "SOL")).toBe("Over the last week, attention rose 30.0% while the SOL price held steady.");
    expect(compareSentence("24h", null, 1, "SOL")).toBeNull();
  });

  test("both lines start where the younger series begins, and the sentence says so", () => {
    const week = [{ t: 0, v: 1 }, { t: 500, v: 2 }];
    const day = [{ t: 400, v: 10 }, { t: 500, v: 11 }];
    expect(sharedStart(0, week, day)).toBe(400);
    expect(sharedStart(450, week, day)).toBe(500);
    expect(compareSentence("listed", 3, -1, "NVDA")).toBe("Since the trend listed, attention rose 3.0% while the NVDA price fell 1.0%.");
  });
});
