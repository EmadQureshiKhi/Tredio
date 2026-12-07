import { describe, expect, test } from "bun:test";
import { BLUESKY_AUTHORS_FROM_SEC, HELD_READINGS_FROM_SEC, METHOD, METHOD_HELD, METHOD_LUNARCRUSH, type Method, measure as measureAt, normalizeCount, ownCaps, readingCounts, SOURCE_MAX_AGE_SEC, type Readings } from "../src";

/**
 * The index moves only when a new reading arrives, never with the clock alone. Perps fill at the next
 * report, so a move the clock makes (a reading fading out of its window) could be computed from the
 * published readings and traded before it happened (review of 2026-12-06).
 */

const HOUR = 3_600;
const SWITCH = HELD_READINGS_FROM_SEC;
/** These tests are about trends listed before the wider scale (wide-scale.test.ts has the others). */
const LISTED = Date.UTC(2026, 11, 3) / 1000;
const measure = (readings: Readings, crypto: boolean, observedAt: number, m: Method = METHOD) => measureAt(readings, crypto, observedAt, LISTED, m);
const r = (value: number, observedAt: number) => ({ value, windowSec: 86_400, observedAt });

describe("readings are held until their source sends a newer one", () => {
  // A trend measured just after the switch: LunarCrush, Wikipedia and Bluesky.
  const taken = SWITCH + HOUR;
  const readings: Readings = { lunarcrush: r(3_000, taken), wikipedia: r(40_000, taken - 2 * HOUR), bluesky: r(300, taken) };

  test("the same readings give the same index at any later time", () => {
    const now = measure(readings, false, taken + 60, METHOD_HELD).points!;
    expect(now).toBeGreaterThan(0);
    for (const later of [6, 12, 14, 18, 30, 72, 24 * 7].map((h) => taken + h * HOUR)) expect(measure(readings, false, later, METHOD_HELD).points).toBe(now);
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
    expect(readingCounts("bluesky", r(300, old), SWITCH + HOUR, METHOD_HELD)).toBe(false);
    expect(readingCounts("bluesky", r(300, kept), SWITCH + 48 * HOUR, METHOD_HELD)).toBe(true);
    // Two attention sources are still needed: Wikipedia beside an expired Bluesky reading measures nothing.
    expect(measure({ wikipedia: r(40_000, SWITCH), bluesky: r(300, old) }, false, SWITCH + HOUR, METHOD_HELD).points).toBeNull();
  });

  test("the switch is one step: the earlier method until it, this one from it", () => {
    const at = SWITCH - 30 * 60;
    const mixed: Readings = { lunarcrush: r(3_000, at), wikipedia: r(40_000, at), bluesky: r(300, at), gdelt: r(50, at) };
    expect(measure(mixed, false, SWITCH - 1).points).toBe(measure(mixed, false, SWITCH - 1, METHOD_LUNARCRUSH).points);
    expect(measure(mixed, false, SWITCH).points).toBe(measure(mixed, false, SWITCH, { ...METHOD_HELD, transition: null }).points);
    // Before the switch a reading counts as the earlier method says; from it, as this one says.
    expect(readingCounts("gdelt", r(50, at), SWITCH - 1)).toBe(true);
    expect(readingCounts("gdelt", r(50, at), SWITCH)).toBe(false);
  });
});

/**
 * Bluesky counts distinct authors from BLUESKY_AUTHORS_FROM_SEC: until then one account posting twice
 * moved a trend nobody posts about (Uber, no Bluesky posts that day) by 3.5 points and a hundred posts
 * by 14.9 (review of 2026-12-06).
 */
describe("Bluesky counts authors, in units of ten, at most a quarter of an index", () => {
  const S = BLUESKY_AUTHORS_FROM_SEC;
  const taken = S + HOUR;
  // Uber on 2026-12-06: LunarCrush, Wikipedia, and no Bluesky author.
  const quiet: Readings = { lunarcrush: r(400, taken), wikipedia: r(5_000, taken - 2 * HOUR), bluesky: r(0, taken) };
  const withAuthors = (n: number): Readings => ({ ...quiet, bluesky: r(n, taken) });
  const move = (n: number) => measure(withAuthors(n), false, taken + 60).points! - measure(quiet, false, taken + 60).points!;

  test("one account, however many times it posts, moves a quiet trend under half a point", () => {
    // It is one author: the count is the same after its first post.
    expect(move(1)).toBeGreaterThan(0);
    expect(move(1)).toBeLessThan(0.5);
    // Under the posts method, two posts from it moved the same trend by more than three points.
    const posts = (n: number) => measure({ ...quiet, bluesky: r(n, S - HOUR) }, false, S - 60).points! - measure({ ...quiet, bluesky: r(0, S - HOUR) }, false, S - 60).points!;
    expect(posts(2)).toBeGreaterThan(3);
  });

  test("ten new authors move it about three points, a hundred about twelve", () => {
    expect(move(10)).toBeGreaterThan(2);
    expect(move(10)).toBeLessThan(4);
    expect(move(100)).toBeLessThan(12);
  });

  test("Bluesky carries at most a quarter of an index, also beside a single other source", () => {
    const two: Readings = { wikipedia: r(40_000, taken), bluesky: r(1_000, taken) };
    const m = measure(two, false, taken + 60);
    expect(m.shares.bluesky).toBeCloseTo(0.25, 9);
    expect(m.shares.wikipedia).toBeCloseTo(0.75, 9);
    const three = measure({ ...quiet, bluesky: r(500, taken) }, false, taken + 60);
    expect(three.shares.bluesky!).toBeLessThanOrEqual(0.25);
    expect(Object.values(three.shares).reduce((a, x) => a + x!, 0)).toBeCloseTo(1, 9);
  });

  test("a Bluesky reading from before the switch counted posts and does not count after it", () => {
    const old = r(300, S - 10 * 60);
    expect(readingCounts("bluesky", old, S - 1)).toBe(true);
    expect(readingCounts("bluesky", old, S)).toBe(false);
    expect(measure({ ...quiet, bluesky: old }, false, S + 60).sources).not.toContain("bluesky");
    expect(readingCounts("bluesky", r(300, S), S + 60)).toBe(true);
  });

  test("the switch is one step, and the same readings still give the same index at any later time", () => {
    const mixed: Readings = { lunarcrush: r(3_000, S - HOUR), wikipedia: r(40_000, S - HOUR), bluesky: r(300, S - HOUR) };
    expect(measure(mixed, false, S - 1).points).toBe(measure(mixed, false, S - 1, METHOD_HELD).points);
    expect(measure(mixed, false, S).points).toBe(measure(mixed, false, S, { ...METHOD, transition: null }).points);
    const now = measure(withAuthors(40), false, taken + 60).points!;
    for (const h of [3, 12, 30, 24 * 7]) expect(measure(withAuthors(40), false, taken + h * HOUR).points).toBe(now);
  });

  test("the scale and the own cap are continuous", () => {
    expect(normalizeCount(1_000, 1_000, 1_000, 10)).toBe(1);
    expect(normalizeCount(0, 1_000, 1_000, 10)).toBe(0);
    expect(normalizeCount(10, 1_000, 1_000, 10)).toBeCloseTo(Math.log(2) / Math.log(101), 12);
    expect(ownCaps([0.6, 0.4], [undefined, 0.25])).toEqual([0.75, 0.25]);
    expect(ownCaps([0.8, 0.2], [undefined, 0.25])).toEqual([0.8, 0.2]);
    const near = ownCaps([0.7499, 0.2501], [undefined, 0.25]);
    expect(near[1]).toBe(0.25);
    expect(near[0]).toBeCloseTo(0.75, 9);
  });
});
