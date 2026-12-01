import { describe, expect, test } from "bun:test";
import { fairPrices, normCdf, upProbability } from "../src/fair";

describe("normCdf", () => {
  test("matches the standard normal within the approximation's error", () => {
    for (const [z, want] of [[-3, 0.0013499], [-1, 0.1586553], [0, 0.5], [1, 0.8413447], [2.5, 0.9937903]] as const) {
      expect(Math.abs(normCdf(z) - want)).toBeLessThan(2e-7);
    }
    expect(normCdf(11)).toBe(1);
    expect(normCdf(-11)).toBe(0);
  });
});

describe("upProbability", () => {
  test("at the money, the chance the index never moves again goes to Down", () => {
    // tau = 1 h: exp(-6) of the time nothing changes (a tie goes Down), otherwise a coin flip.
    expect(upProbability(50, 50, 3600)).toBeCloseTo((1 - Math.exp(-6)) * 0.5, 9);
    // A 15-minute series at the money is worth about 0.39.
    expect(upProbability(50, 50, 900)).toBeCloseTo((1 - Math.exp(-1.5)) * 0.5, 9);
  });

  test("matches the program's reference points", () => {
    const cases: Array<[number, number, number, number]> = [
      [55, 50, 3600, 0.7823167],
      [45, 50, 86_400, 0.4303038],
      [10, 90, 604_800, 0.0831607],
    ];
    for (const [i, o, tau, want] of cases) expect(Math.abs(upProbability(i, o, tau) - want)).toBeLessThan(1e-6);
  });

  test("is bounded to [0.02, 0.98] and settles at expiry, ties going Down", () => {
    expect(upProbability(60, 50, 0)).toBe(0.98);
    expect(upProbability(50, 50, 0)).toBe(0.02);
    expect(upProbability(72.4, 60, 600)).toBe(0.98);
    expect(upProbability(90, 10, 60)).toBe(0.98);
    expect(upProbability(0, 50, 3600)).toBe(0.02);
  });

  test("is the same in raw index units and in points", () => {
    expect(upProbability(55_000_000, 50_000_000, 3600)).toBeCloseTo(upProbability(55, 50, 3600), 12);
  });

  test("rises with the index and Down is its complement", () => {
    let last = 0;
    for (let i = 30; i <= 70; i += 5) {
      const p = upProbability(i, 50, 86_400);
      expect(p).toBeGreaterThanOrEqual(last);
      last = p;
    }
    const f = fairPrices(55, 50, 3600);
    expect(f.up + f.down).toBeCloseTo(1, 12);
  });
});
