import { describe, expect, test } from "bun:test";
import { allowanceOf, linksPerDay, NO_STANDING, rankingNeeds } from "../src/standing";

describe("standing", () => {
  test("a new account starts small; days with trades and volume raise the allowance, to a ceiling", () => {
    expect(allowanceOf(NO_STANDING)).toEqual({ perHour: 60, perDay: 60, solPerDay: 0.015 });
    // Opened on its own rent (no ticket, no puzzle): nothing until it has traded on a day (a Blink's trade counts); the team's labelled accounts keep the ceiling.
    expect(allowanceOf({ ...NO_STANDING, selfOpened: true })).toEqual({ perHour: 0, perDay: 0, solPerDay: 0 });
    expect(allowanceOf({ ...NO_STANDING, selfOpened: true, volumeUsdc: 5_000 })).toEqual({ perHour: 0, perDay: 0, solPerDay: 0 });
    expect(allowanceOf({ ...NO_STANDING, selfOpened: true, activeDays: 1 })).toEqual(allowanceOf({ ...NO_STANDING, activeDays: 1 }));
    expect(allowanceOf({ ...NO_STANDING, selfOpened: true, label: 2 }).solPerDay).toBe(0.25);
    expect(allowanceOf({ ...NO_STANDING, activeDays: 4, volumeUsdc: 1_000 })).toEqual({ perHour: 60, perDay: 180, solPerDay: 0.04 });
    expect(allowanceOf({ ...NO_STANDING, activeDays: 30, volumeUsdc: 1_000 })).toEqual({ perHour: 208, perDay: 830, solPerDay: 0.17 });
    expect(allowanceOf({ ...NO_STANDING, activeDays: 200, volumeUsdc: 10_000_000 })).toEqual({ perHour: 240, perDay: 2_000, solPerDay: 0.25 });
    // Volume adds at most 400 transactions and 0.05 SOL a day: washing 50,000 USDC in a day of trading reaches that, not the ceiling (review, round 8).
    expect(allowanceOf({ ...NO_STANDING, activeDays: 1, volumeUsdc: 50_000 })).toEqual({ perHour: 122, perDay: 485, solPerDay: 0.07 });
    expect(allowanceOf({ ...NO_STANDING, activeDays: 1, volumeUsdc: 10_000_000 })).toEqual(allowanceOf({ ...NO_STANDING, activeDays: 1, volumeUsdc: 50_000 }));
    // The rest of the way takes days traded: 37 of them.
    expect(allowanceOf({ ...NO_STANDING, activeDays: 37, volumeUsdc: 50_000 }).solPerDay).toBe(0.25);
    expect(allowanceOf({ ...NO_STANDING, activeDays: 36, volumeUsdc: 50_000 }).solPerDay).toBeLessThan(0.25);
    // The team's accounts (house liquidity and demo traders, labelled by the admin) get the ceiling.
    expect(allowanceOf({ ...NO_STANDING, label: 1 })).toEqual({ perHour: 240, perDay: 2_000, solPerDay: 0.25 });
    expect(allowanceOf({ ...NO_STANDING, label: 2 })).toEqual({ perHour: 240, perDay: 2_000, solPerDay: 0.25 });
  });

  test("ranking needs list what is missing, and links grow with days of trading", () => {
    expect(rankingNeeds({ closedTrades: 12, activeDays: 1, volumeUsdc: 500 })).toEqual([{ what: "activeDays", have: 1, need: 3 }]);
    expect(rankingNeeds({ closedTrades: 10, activeDays: 3, volumeUsdc: 100 })).toEqual([]);
    expect([0, 1, 5, 50].map((d) => linksPerDay({ activeDays: d, label: 0 }))).toEqual([2, 4, 12, 20]);
  });
});
