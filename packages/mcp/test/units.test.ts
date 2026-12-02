import { describe, expect, test } from "bun:test";
import { anchoredBuyTick, anchoredSellTick, fairUpUsdc, upProbabilityWad } from "@tredio/sdk";
import { fromUnits, toUnits } from "../src/units";
import { upProbability } from "@tredio/sdk";

describe("decimal helpers", () => {
  test("round trips", () => {
    expect(toUnits("1")).toBe(1_000_000n);
    expect(toUnits("0.000001")).toBe(1n);
    expect(toUnits(2.5)).toBe(2_500_000n);
    expect(toUnits("12.34", 2)).toBe(1234n);
    expect(fromUnits(1_500_000n)).toBe("1.5");
    expect(fromUnits(0n)).toBe("0");
    expect(fromUnits(-250_000n)).toBe("-0.25");
    expect(fromUnits(10n ** 18n, 18)).toBe("1");
  });
  test("refuses what is not an amount", () => {
    expect(() => toUnits("1.0000001")).toThrow("decimal places");
    expect(() => toUnits("-1")).toThrow();
    expect(() => toUnits("1e3")).toThrow();
    expect(() => toUnits(-1)).toThrow();
  });
});

describe("fair value and the anchored band (the program's vectors)", () => {
  const P = 1_000_000n;
  test("bounds and expiry", () => {
    expect(fairUpUsdc(60n * P, 50n * P, 0n)).toBe(980_000n);
    expect(fairUpUsdc(50n * P, 50n * P, 0n)).toBe(20_000n);
    const mid = fairUpUsdc(50n * P, 50n * P, 86_400n);
    expect(mid >= 490_000n && mid <= 510_000n).toBe(true);
  });
  test("matches the float model within 1e-6", () => {
    for (const [i, o, tau] of [[50, 50, 3600], [55, 50, 3600], [45, 50, 86_400], [72.4, 60, 600], [10, 90, 604_800], [90, 10, 60]] as const) {
      const got = Number(upProbabilityWad(BigInt(Math.round(i * 1e6)), BigInt(Math.round(o * 1e6)), BigInt(tau))) / 1e18;
      expect(Math.abs(got - upProbability(i * 1e6, o * 1e6, tau))).toBeLessThan(1e-6);
    }
  });
  test("anchored limits", () => {
    expect(anchoredBuyTick(500_000n)).toBe(600);
    expect(anchoredSellTick(500_000n)).toBe(400);
    expect(anchoredSellTick(500_500n)).toBe(401);
    expect(anchoredSellTick(50_000n)).toBe(1);
    expect(anchoredBuyTick(950_000n)).toBe(999);
  });
});
