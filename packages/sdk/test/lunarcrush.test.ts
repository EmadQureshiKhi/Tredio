import { describe, expect, test } from "bun:test";
import {
  boundTerms,
  LUNARCRUSH_LAG_SEC,
  LunarcrushNoReading,
  lunarcrushSeriesUrl,
  lunarcrushTopic,
  lunarcrushTopicOf,
  measure as measureAt,
  METHOD as METHOD_NOW,
  METHOD_LUNARCRUSH as METHOD_WITH_TRANSITION,
  parseLunarcrushSeries,
  readRef,
  refBinding,
  windowProblem, type Method, type Readings
} from "../src";

/** The LunarCrush method once its phase-in was over: these tests are about that method, not the move to it. */
const METHOD: Method = { ...METHOD_WITH_TRANSITION, transition: null };
/** Trends listed before the wider scale. */
const LISTED = Date.UTC(2026, 11, 3) / 1000;
const measure = (readings: Readings, crypto: boolean, observedAt: number, m: Method = METHOD) => measureAt(readings, crypto, observedAt, LISTED, m);

const HOUR = 3_600;
const to = 1_796_342_400; // an hour boundary
const from = to - 24 * HOUR;
const series = (topic: string, perHour: (h: number) => number, hours = 24, start = from) => ({
  config: { id: encodeURIComponent(topic), topic, generated: to + 4_000 },
  data: Array.from({ length: hours }, (_, h) => ({ time: start + h * HOUR, contributors_created: perHour(h), posts_created: perHour(h) + 1, interactions: 1_000 })),
});

describe("LunarCrush readings", () => {
  test("topics are lowercase words, digits, spaces, # and $, with accents dropped and punctuation as spaces", () => {
    expect(lunarcrushTopic("Star Wars: Starfighter")).toBe("star wars starfighter");
    expect(lunarcrushTopic("Pokémon Legends Z-A")).toBe("pokemon legends z a");
    expect(lunarcrushTopic("$SOL")).toBe("$sol");
    expect(lunarcrushTopic("Jensen Huang's Congressional Testimony")).toBe("jensen huang s congressional testimony");
    expect(lunarcrushTopic("  ")).toBeNull();
    expect(lunarcrushTopic("!!")).toBeNull();
  });

  test("the request asks for the window's 24 hourly buckets by their starts", () => {
    const url = new URL(lunarcrushSeriesUrl("star wars starfighter", from, to));
    expect(url.pathname).toBe("/api4/public/topic/star%20wars%20starfighter/time-series/v1");
    expect(url.searchParams.get("bucket")).toBe("hour");
    expect(Number(url.searchParams.get("start"))).toBe(from);
    expect(Number(url.searchParams.get("end"))).toBe(to - HOUR);
  });

  test("a reading sums distinct creators over the window's buckets and ignores buckets outside it", () => {
    const answer = series("gta 6", (h) => 10 + h, 26, from - HOUR);
    // 26 buckets from an hour before the window to an hour after it: only the 24 inside count.
    expect(parseLunarcrushSeries(answer, "gta 6", from, to)).toBe(Array.from({ length: 24 }, (_, h) => 10 + h + 1).reduce((a, b) => a + b, 0));
  });

  test("a topic answered under another name, an unknown topic and a missing hour are no reading, never zero", () => {
    expect(() => parseLunarcrushSeries(series("$huang", () => 1), "jensen huang", from, to)).toThrow(LunarcrushNoReading);
    // A cashtag comes back under its asset's topic: that is the asset, so it counts.
    expect(parseLunarcrushSeries(series("solana", () => 2), "$sol", from, to)).toBe(48);
    expect(() => parseLunarcrushSeries({ config: {}, data: series("x", () => 1).data }, "$sol", from, to)).toThrow(LunarcrushNoReading);
    expect(() => parseLunarcrushSeries({ config: { topic: "zz unknown" }, data: [] }, "zz unknown", from, to)).toThrow(LunarcrushNoReading);
    expect(() => parseLunarcrushSeries(series("gta 6", () => 5, 23), "gta 6", from, to)).toThrow(LunarcrushNoReading);
    expect(() => parseLunarcrushSeries({ error: "You must have an active Individual or higher subscription" }, "gta 6", from, to)).toThrow("malformed");
    expect(() => parseLunarcrushSeries(series("gta 6", (h) => (h === 3 ? -1 : 1)), "gta 6", from, to)).toThrow("malformed");
    // A quiet topic LunarCrush knows is a real zero.
    expect(parseLunarcrushSeries(series("2026 spanish general election", () => 0), "2026 spanish general election", from, to)).toBe(0);
  });

  test("a window must be 24 whole hours ending on an hour", () => {
    const ok = { from, to, topic: "gta 6" };
    expect(windowProblem("lunarcrush", { windowSec: 86_400, observedAt: to }, ok, to + LUNARCRUSH_LAG_SEC)).toBeNull();
    expect(windowProblem("lunarcrush", { windowSec: 86_400, observedAt: to + 60 }, { ...ok, from: from + 60, to: to + 60 }, to + 2 * HOUR)).toContain("hour");
    expect(readRef({ from, to, topic: "gta 6" })).toEqual({ from, to, topic: "gta 6" });
    expect(readRef({ from, to, topic: "" })).toBeNull();
  });
});

describe("the LunarCrush topic a trend binds", () => {
  const listed = (identifier: string, asset: string | null = null) => ({ identifier, asset, reviewRequestHash: null, reviewResponseHash: null });

  test("one rule, no choice: the cashtag for crypto and equity, else the slug's words", () => {
    expect(lunarcrushTopicOf(boundTerms(listed("topic:star-wars-starfighter"), null))).toBe("star wars starfighter");
    expect(lunarcrushTopicOf(boundTerms(listed("crypto:sol"), null))).toBe("$sol");
    expect(lunarcrushTopicOf(boundTerms(listed("equity:nvda"), null))).toBe("$nvda");
  });

  test("the first keyword a review bound, when there is a review", () => {
    expect(lunarcrushTopicOf({ slug: "grand-theft-auto-vi", ticker: null, basis: "review", keywords: ["GTA 6", "Grand Theft Auto VI"], article: null })).toBe("gta 6");
    expect(lunarcrushTopicOf({ slug: "x", ticker: null, basis: "unavailable", keywords: null, article: null })).toBeNull();
  });

  test("a signer refuses any other topic, and cannot judge one while the review is unavailable", () => {
    const b = boundTerms(listed("topic:star-wars-starfighter"), null);
    expect(refBinding("lunarcrush", { topic: "star wars starfighter" }, b)).toBe("ok");
    expect(refBinding("lunarcrush", { topic: "star wars" }, b)).toBe("unbound");
    expect(refBinding("lunarcrush", {}, b)).toBe("unbound");
    expect(refBinding("lunarcrush", { topic: "anything" }, { ...b, basis: "unavailable" })).toBe("unknown");
  });
});

describe("the method with LunarCrush", () => {
  test("LunarCrush is an attention source: with Bluesky it measures a trend, alone it does not", () => {
    const r = (value: number) => ({ value, windowSec: 86_400, observedAt: to });
    expect(measure({ lunarcrush: r(142) }, false, to).points).toBeNull();
    const m = measure({ lunarcrush: r(142), bluesky: r(66) }, false, to);
    expect(m.points).not.toBeNull();
    expect(m.sources.sort()).toEqual(["bluesky", "lunarcrush"]);
    expect(METHOD.lunarcrush.weight).toBeGreaterThan(METHOD.bluesky.weight);
  });

  test("a hundred posts from one Bluesky account move a quiet trend far less than before", () => {
    const r = (value: number) => ({ value, windowSec: 86_400, observedAt: to });
    // Star Wars: Starfighter on 2026-12-04: 142 LunarCrush creators, 38,114 Wikipedia views, 66 Bluesky posts.
    const base = { lunarcrush: r(142), wikipedia: r(38_114), bluesky: r(66) };
    const moved = measure({ ...base, bluesky: r(166) }, false, to).points! - measure(base, false, to).points!;
    // Before: Bluesky weighed 0.35 and no LunarCrush reading stood beside it (the same posts moved it 6.6 points).
    const before = { ...METHOD, bluesky: { ...METHOD.bluesky, weight: 0.35 } };
    const old = { wikipedia: r(38_114), bluesky: r(66) };
    const movedBefore = measure({ ...old, bluesky: r(166) }, false, to, before).points! - measure(old, false, to, before).points!;
    expect(movedBefore).toBeGreaterThan(6);
    expect(moved).toBeLessThan(3);
    expect(moved).toBeLessThan(movedBefore / 2);
  });
});

describe("the move to LunarCrush is phased in", () => {
  const T = METHOD_WITH_TRANSITION.transition!;
  const r = (value: number, at: number) => ({ value, windowSec: 86_400, observedAt: at });
  const readingsAt = (at: number) => ({ lunarcrush: r(142, at - 3_600), wikipedia: r(38_114, at - 7_200), bluesky: r(66, at - 600), gdelt: r(1, at - 600) });
  const at = (f: number) => Math.round(T.fromSec + f * (T.toSec - T.fromSec));

  test("the previous method until it starts, the new one once it ends, and a straight line in between", () => {
    const before = (x: number) => measureAt(readingsAt(x), false, x, LISTED, METHOD_WITH_TRANSITION.transition!.previous).points!;
    const after = (x: number) => measureAt(readingsAt(x), false, x, LISTED, METHOD).points!;
    // The method in force today recomputes those days the same way (each method keeps its own transitions).
    expect(measureAt(readingsAt(at(0)), false, at(0), LISTED).points).toBe(before(at(0)));
    expect(measureAt(readingsAt(at(0)), false, at(0), LISTED, METHOD_NOW).points).toBe(before(at(0)));
    expect(measureAt(readingsAt(at(1)), false, at(1), LISTED, METHOD_WITH_TRANSITION).points).toBe(after(at(1)));
    expect(measureAt(readingsAt(at(1)), false, at(1), LISTED, METHOD_NOW).points).toBe(after(at(1)));
    const mid = at(0.5);
    expect(measureAt(readingsAt(mid), false, mid, LISTED).points!).toBeCloseTo((before(mid) + after(mid)) / 2, 1);
    expect(measureAt(readingsAt(mid), false, mid, LISTED, METHOD_NOW).points!).toBe(measureAt(readingsAt(mid), false, mid, LISTED, METHOD_WITH_TRANSITION).points!);
    // No step anywhere: an hour moves the index by a twenty-fourth of the gap at most (plus rounding).
    const gap = Math.abs(after(mid) - before(mid));
    for (let f = 0; f < 1; f += 1 / 24) expect(Math.abs(measureAt(readingsAt(at(f + 1 / 24)), false, at(f + 1 / 24), LISTED).points! - measureAt(readingsAt(at(f)), false, at(f), LISTED).points!)).toBeLessThan(gap / 24 + 0.05);
  });

  test("the previous method never counts LunarCrush, so a reading of it alone beside one source measures nothing yet", () => {
    const x = at(0);
    expect(measureAt({ lunarcrush: r(5_000, x), bluesky: r(66, x) }, false, x, LISTED).points).toBeNull();
    // Halfway, a trend only the new method can measure takes the new method's index.
    const y = at(0.5);
    expect(measureAt({ lunarcrush: r(5_000, y), bluesky: r(66, y) }, false, y, LISTED).points).toBe(measureAt({ lunarcrush: r(5_000, y), bluesky: r(66, y) }, false, y, LISTED, METHOD).points);
  });
});

