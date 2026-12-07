import { describe, expect, test } from "bun:test";
import {
  ATTENTION_SOURCES,
  BLUESKY_AUTHORS_FROM_SEC,
  METHOD,
  METHOD_HELD,
  type Method,
  measurable,
  measure,
  type Readings,
  SOURCE_MAX_AGE_SEC as AGE,
  saturationFor,
  toIndexUnits,
  WIDE_SCALE,
  WIDE_SCALE_FROM_SEC,
  wideScale,
} from "../src";
import live from "./fixtures/live-trends-2026-12-07.json";

/**
 * The wider scale applies by listing time: a trend listed at or after WIDE_SCALE_FROM_SEC is measured
 * against wider saturation points, and every trend listed before is measured exactly as before, so no
 * open position on an existing trend changes value when the scale changes (index-method.md).
 */

const DAY = 86_400;
const S = WIDE_SCALE_FROM_SEC;

/**
 * The method in force before the wider scale, written out number by number as it stood (commit f60f3a4),
 * with no `listedFrom`: a trend listed before the switch must measure the same under METHOD.
 */
const BEFORE: Method = {
  lunarcrush: { weight: 0.6, clip: 200_000, saturation: 20_000, maxAgeSec: AGE.lunarcrush },
  bluesky: { weight: 0.2, clip: 1_000, saturation: 1_000, scale: 10, maxShare: 0.25, fromSec: BLUESKY_AUTHORS_FROM_SEC, maxAgeSec: AGE.bluesky },
  gdelt: { weight: 0, clip: 20_000, saturation: 3_000, maxAgeSec: AGE.gdelt },
  wikipedia: { weight: 0.25, clip: 5_000_000, saturation: 150_000, maxAgeSec: AGE.wikipedia },
  hn: { weight: 0.15, clip: 5_000, saturation: 300, maxAgeSec: AGE.hn },
  nansen: { weight: 0.2, scaleUsd: 500_000, maxAgeSec: AGE.nansen, minConfirmNetflowUsd: 100_000 },
  minSources: 2,
  maxShare: 0.5,
  fadeShare: 0.25,
  heldFromSec: METHOD_HELD.heldFromSec,
  transition: { fromSec: BLUESKY_AUTHORS_FROM_SEC, toSec: BLUESKY_AUTHORS_FROM_SEC, previous: METHOD_HELD },
};

/** The wider scale as plain saturation points, with no switch: what a trend listed from the switch on is measured with. */
const WIDE: Method = {
  ...BEFORE,
  lunarcrush: { ...BEFORE.lunarcrush, saturation: WIDE_SCALE.lunarcrush },
  wikipedia: { ...BEFORE.wikipedia, saturation: WIDE_SCALE.wikipedia },
};

interface LiveTrend {
  identifier: string;
  assetClass: string;
  createdAt: number;
  updatedAt: number;
  index: number;
  readings: Readings;
}
const trends = live as unknown as LiveTrend[];
const units = (points: number) => BigInt(Math.round(points * 100)) * 10_000n;

/** A small seeded generator, so the random cases are the same every run. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Random readings across every source, with counts from zero to past every clip on a log scale. */
function randomCase(rand: () => number) {
  const observedAt = BLUESKY_AUTHORS_FROM_SEC + Math.floor(rand() * 400 * DAY);
  const count = () => (rand() < 0.1 ? 0 : Math.round(Math.exp(rand() * Math.log(20_000_000))));
  const readings: Readings = {};
  for (const s of [...ATTENTION_SOURCES, "hn"] as const) {
    if (rand() < 0.8) readings[s] = { value: count(), windowSec: DAY, observedAt: observedAt - Math.floor(rand() * 3 * DAY) };
  }
  const crypto = rand() < 0.3;
  if (crypto && rand() < 0.7) readings.nansen = { value: (rand() - 0.5) * 4_000_000, windowSec: DAY, observedAt: observedAt - 3_600 };
  return { readings, crypto, observedAt };
}

describe("trends listed before the switch are measured exactly as before", () => {
  test("the 25 live trends of 2026-12-07 recompute to the indexes the signers signed", () => {
    expect(trends).toHaveLength(25);
    for (const t of trends) {
      const crypto = t.assetClass === "crypto";
      const m = measure(t.readings, crypto, t.updatedAt, t.createdAt);
      expect(toIndexUnits(m.points!)).toBe(units(t.index));
      // Listed a second before the switch, or measured long after it: the same.
      expect(measure(t.readings, crypto, t.updatedAt, S - 1)).toEqual(m);
      expect(measure(t.readings, crypto, S + 30 * DAY, t.createdAt)).toEqual(measure(t.readings, crypto, S + 30 * DAY, t.createdAt, BEFORE));
    }
  });

  test("bit for bit: 20,000 random cases give the same measurement as the method written out as it stood", () => {
    const rand = prng(20261207);
    for (let i = 0; i < 20_000; i++) {
      const { readings, crypto, observedAt } = randomCase(rand);
      const listedAt = Math.min(observedAt, S - 1 - Math.floor(rand() * 30 * DAY));
      expect(measure(readings, crypto, observedAt, listedAt)).toEqual(measure(readings, crypto, observedAt, listedAt, BEFORE));
    }
  });
});

describe("trends listed at or after the switch are measured on the wider scale", () => {
  /** The live trends of 2026-12-07 on the wider scale, as if listed at the switch: the calibration (index-method.md). */
  const CALIBRATION: Record<string, number> = {
    "person:jensen-huang": 92.36,
    "person:donald-trump": 91,
    "equity:nvda": 86.41,
    "topic:openai": 86.47,
    "equity:rddt": 84.15,
    "topic:premier-league": 84.12,
    "equity:googl": 84.29,
    "topic:fortnite": 88.43,
    "commodity:gold": 82.95,
    "topic:manchester-united": 80.82,
    "topic:playstation": 80.85,
    "topic:nintendo": 79.13,
    "equity:msft": 76.41,
    "person:taylor-swift": 75.95,
    "topic:warren-buffett": 75.16,
    "topic:grand-theft-auto-vi": 71.6,
    "crypto:eth": 69.97,
    "person:lionel-messi": 67.77,
    "topic:dune-part-three": 66.8,
    "person:jeff-bezos": 64.13,
    "topic:spotify-wrapped": 62.11,
    "equity:orcl": 61.57,
    "equity:uber": 54.82,
    "topic:star-wars-starfighter": 46.01,
    "topic:jensen-huang-s-congressional-testimony.2": 6.71,
  };

  test("the live trends of 2026-12-07: the most-discussed spread out, the others come down by the same ratio of each component", () => {
    const wide = new Map(trends.map((t) => [t.identifier, measure(t.readings, t.assetClass === "crypto", S + 60, S).points!]));
    expect(Object.fromEntries(wide)).toEqual(CALIBRATION);
    // The eleven at 88 to 96.3 on today's scale spread over about 81 to 92.4, three of them still above 88.
    const top = trends.filter((t) => t.index >= 88).map((t) => wide.get(t.identifier)!);
    expect(top).toHaveLength(11);
    expect(Math.min(...top)).toBeGreaterThan(80);
    expect(Math.max(...top)).toBeLessThan(93);
    expect([...wide.values()].filter((p) => p >= 88)).toHaveLength(3);
    // Every other trend comes down by less than 7.5 points, and keeps its place among the others.
    for (const t of trends.filter((x) => x.index < 88)) expect(t.index - wide.get(t.identifier)!).toBeLessThan(7.5);
    const order = (f: (t: LiveTrend) => number) => trends.filter((t) => t.index < 88).sort((a, b) => f(b) - f(a)).map((t) => t.identifier);
    expect(order((t) => wide.get(t.identifier)!)).toEqual(order((t) => t.index));
  });

  test("the wider scale is exactly its saturation points: LunarCrush 100,000 creators and Wikipedia 300,000 views", () => {
    expect(saturationFor(METHOD.lunarcrush, S)).toBe(100_000);
    expect(saturationFor(METHOD.lunarcrush, S - 1)).toBe(20_000);
    expect(saturationFor(METHOD.wikipedia, S)).toBe(300_000);
    expect(saturationFor(METHOD.wikipedia, S - 1)).toBe(150_000);
    // Bluesky's count stops at 1,000 people, and Hacker News is a boost: neither moves.
    expect(saturationFor(METHOD.bluesky, S)).toBe(1_000);
    expect(saturationFor(METHOD.hn, S)).toBe(300);
    const rand = prng(7);
    for (let i = 0; i < 5_000; i++) {
      const { readings, crypto, observedAt } = randomCase(rand);
      const at = Math.max(observedAt, S) + Math.floor(rand() * 30 * DAY);
      const listedAt = S + Math.floor(rand() * (at - S + 1));
      expect(measure(readings, crypto, at, listedAt)).toEqual(measure(readings, crypto, at, listedAt, WIDE));
    }
  });
});

describe("the switch goes by listing time, never by observation time", () => {
  // Donald Trump's readings of 2026-12-07, observed again well after the switch.
  const trump = trends.find((t) => t.identifier === "person:donald-trump")!;
  const at = S + 7 * DAY;
  const points = (listedAt: number, observedAt = at) => measure(trump.readings, false, observedAt, listedAt).points;

  test("the same readings at the same time: a trend listed a second before the switch keeps its scale, one listed at it takes the wider one", () => {
    expect(points(S - 1)).toBe(95.69);
    expect(points(S)).toBe(91);
    expect(points(S + DAY)).toBe(91);
    // An existing trend observed a month after the switch is still on its own scale, so its open positions never move with the switch.
    expect(points(S - 30 * DAY, S + 30 * DAY)).toBe(95.69);
    expect(wideScale(S - 1)).toBe(false);
    expect(wideScale(S)).toBe(true);
  });

  test("a listing at the switch: its observation time is its listing time, so the listing and every report after it share a scale", () => {
    // The listing is measured at its own observation time; the registry keeps that time as the slot's
    // `created_at`, which every later report reads as the trend's listing time.
    for (const listing of [S - 1, S, S + 1]) {
      const listed = measure(trump.readings, false, listing, listing).points;
      const firstReport = measure(trump.readings, false, listing + 420, listing).points;
      expect(firstReport).toBe(listed);
      expect(listed).toBe(listing >= S ? 91 : 95.69);
    }
  });
});

describe("a wider scale moves saturation points only", () => {
  test("weights, windows, caps and switches are the same on both scales, and every clip stays at or above the wider saturation", () => {
    for (const s of [...ATTENTION_SOURCES, "hn"] as const) {
      const { listedFrom, ...rest } = METHOD[s];
      expect(rest).toEqual(BEFORE[s]);
      if (listedFrom) {
        expect(listedFrom.fromSec).toBe(S);
        expect(METHOD[s].clip).toBeGreaterThanOrEqual(listedFrom.saturation);
        expect(listedFrom.saturation).toBeGreaterThan(METHOD[s].saturation);
      }
    }
    expect({ ...METHOD, lunarcrush: null, wikipedia: null }).toEqual({ ...BEFORE, lunarcrush: null, wikipedia: null });
  });

  test("whether a trend is measured at all, and from which attention sources, does not depend on its scale", () => {
    const rand = prng(42);
    for (let i = 0; i < 5_000; i++) {
      const { readings, crypto, observedAt } = randomCase(rand);
      const narrow = measure(readings, crypto, observedAt, S - 1);
      const wide = measure(readings, crypto, observedAt, S);
      expect(wide.points === null).toBe(narrow.points === null);
      expect(measurable(readings, observedAt)).toBe(measure(readings, false, observedAt, S).points !== null);
      // Hacker News joins only where it raises the mean, which can differ between scales; the rest cannot.
      expect(wide.sources.filter((x) => x !== "hn")).toEqual(narrow.sources.filter((x) => x !== "hn"));
      if (wide.points !== null) expect(wide.points).toBeLessThanOrEqual(narrow.points!);
    }
  });
});
