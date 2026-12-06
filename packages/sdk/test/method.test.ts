import { describe, expect, test } from "bun:test";
import { HELD_READINGS_FROM_SEC, METHOD, METHOD_LUNARCRUSH, measure, readingCounts, SOURCE_MAX_AGE_SEC, type Readings } from "../src";

/**
 * The index moves only when a new reading arrives, never with the clock alone. Perps fill at the next
 * report, so a move the clock makes (a reading fading out of its window) could be computed from the
 * published readings and traded before it happened (review of 2026-12-06).
 */

const HOUR = 3_600;
const SWITCH = HELD_READINGS_FROM_SEC;
const r = (value: number, observedAt: number) => ({ value, windowSec: 86_400, observedAt });

describe("readings are held until their source sends a newer one", () => {
  // A trend measured just after the switch: LunarCrush, Wikipedia and Bluesky.
  const taken = SWITCH + HOUR;
  const readings: Readings = { lunarcrush: r(3_000, taken), wikipedia: r(40_000, taken - 2 * HOUR), bluesky: r(300, taken) };

  test("the same readings give the same index at any later time", () => {
    const now = measure(readings, false, taken + 60).points!;
    expect(now).toBeGreaterThan(0);
    for (const later of [6, 12, 14, 18, 30, 72, 24 * 7].map((h) => taken + h * HOUR)) expect(measure(readings, false, later).points).toBe(now);
  });

  test("under the earlier method the same readings faded with the clock alone, a move anyone could compute ahead", () => {
    const at = (h: number) => measure(readings, false, taken + h * HOUR, METHOD_LUNARCRUSH).points;
    // Bluesky's two-hour window: its weight is gone after two hours and the index steps to the rest.
    expect(at(1)).not.toBe(at(3));
  });

  test("a new reading moves the index; nothing else does", () => {
    const before = measure(readings, false, taken + 20 * HOUR).points!;
    const fresh = { ...readings, bluesky: r(900, taken + 20 * HOUR) };
    expect(measure(fresh, false, taken + 20 * HOUR + 60).points!).toBeGreaterThan(before);
  });

  test("GDELT is out of the blend", () => {
    expect(METHOD.gdelt.weight).toBe(0);
    const withGdelt = { ...readings, gdelt: r(5_000, taken) };
    expect(measure(withGdelt, false, taken + 60).points).toBe(measure(readings, false, taken + 60).points);
    expect(measure(withGdelt, false, taken + 60).sources).not.toContain("gdelt");
    expect(readingCounts("gdelt", r(5_000, taken), taken + 60)).toBe(false);
  });

  test("a reading that had already left its window at the switch never counts again", () => {
    const old = SWITCH - SOURCE_MAX_AGE_SEC.bluesky - 60;
    const kept = SWITCH - SOURCE_MAX_AGE_SEC.bluesky + 60;
    expect(readingCounts("bluesky", r(300, old), SWITCH + HOUR)).toBe(false);
    expect(readingCounts("bluesky", r(300, kept), SWITCH + 48 * HOUR)).toBe(true);
    // Two attention sources are still needed: Wikipedia beside an expired Bluesky reading measures nothing.
    expect(measure({ wikipedia: r(40_000, SWITCH), bluesky: r(300, old) }, false, SWITCH + HOUR).points).toBeNull();
  });

  test("the switch is one step: the earlier method until it, this one from it", () => {
    const at = SWITCH - 30 * 60;
    const mixed: Readings = { lunarcrush: r(3_000, at), wikipedia: r(40_000, at), bluesky: r(300, at), gdelt: r(50, at) };
    expect(measure(mixed, false, SWITCH - 1).points).toBe(measure(mixed, false, SWITCH - 1, METHOD_LUNARCRUSH).points);
    expect(measure(mixed, false, SWITCH).points).toBe(measure(mixed, false, SWITCH, { ...METHOD, transition: null }).points);
    // Before the switch a reading counts as the earlier method says; from it, as this one says.
    expect(readingCounts("gdelt", r(50, at), SWITCH - 1)).toBe(true);
    expect(readingCounts("gdelt", r(50, at), SWITCH)).toBe(false);
  });
});
