// The attention index method: how the readings of a trend's sources become its 0 to 100 index
// (apps/oracle/docs/index-method.md). The coordinator, every signer and the enclave all import this
// one module, so they cannot compute differently; changing anything here is a method change that
// the coordinator, the five signer hosts and the enclave (a new image, so a new key) take together.
// Pure and deterministic, so anyone can recompute a reported value from the published readings.
import { SOURCE_MAX_AGE_SEC as AGE, type AttentionSource } from "./sources";

export type SourceName = AttentionSource;

/** Sources that measure attention on their own; a measurement needs `minSources` of them. */
export const ATTENTION_SOURCES = ["lunarcrush", "gdelt", "wikipedia", "bluesky"] as const satisfies readonly SourceName[];

export interface CountSource {
  weight: number;
  clip: number;
  saturation: number;
  maxAgeSec: number;
}

export interface Method {
  /** Distinct creators posting about the trend's topic on X, YouTube, TikTok, Reddit, Instagram and news, as LunarCrush counts them. */
  lunarcrush: CountSource;
  bluesky: CountSource;
  gdelt: CountSource;
  wikipedia: CountSource;
  /** A boost: it enters only when it raises the index. */
  hn: CountSource;
  nansen: { weight: number; scaleUsd: number; maxAgeSec: number; minConfirmNetflowUsd: number };
  /** Attention sources (LunarCrush, GDELT, Wikipedia, Bluesky) that must be live for a trend to be measured at all. */
  minSources: number;
  /** The largest share of the index any one source may carry; the rest share the remainder by weight. */
  maxShare: number;
  /** The last part of each source's age window over which a reading's weight falls linearly to zero. */
  fadeShare: number;
  /**
   * A method change phased in: until `fromSec` the index is the previous method's, from `toSec` this
   * one's, and in between it moves linearly from one to the other, so a change of weights or a new
   * source never steps an index at a known instant. Every signer and the enclave run the same
   * blend. Null once no transition is under way.
   */
  transition: { fromSec: number; toSec: number; previous: Method } | null;
}

/**
 * The method until 2026-12-04: Bluesky at 0.35 and GDELT at 0.3 beside Wikipedia, with no LunarCrush
 * reading (weight 0 leaves a source out). Kept for the transition to METHOD; remove it once the
 * transition is over.
 */
export const METHOD_BEFORE_LUNARCRUSH: Method = {
  lunarcrush: { weight: 0, clip: 200_000, saturation: 20_000, maxAgeSec: AGE.lunarcrush },
  bluesky: { weight: 0.35, clip: 10_000, saturation: 1_000, maxAgeSec: AGE.bluesky },
  gdelt: { weight: 0.3, clip: 20_000, saturation: 3_000, maxAgeSec: AGE.gdelt },
  wikipedia: { weight: 0.25, clip: 5_000_000, saturation: 150_000, maxAgeSec: AGE.wikipedia },
  hn: { weight: 0.15, clip: 5_000, saturation: 300, maxAgeSec: AGE.hn },
  nansen: { weight: 0.2, scaleUsd: 500_000, maxAgeSec: AGE.nansen, minConfirmNetflowUsd: 100_000 },
  minSources: 2,
  maxShare: 0.5,
  fadeShare: 0.25,
  transition: null,
};

/** When the move to LunarCrush starts (unix seconds), and how long it takes. */
export const LUNARCRUSH_TRANSITION_FROM_SEC = Date.UTC(2026, 11, 4, 16, 0, 0) / 1000;
export const LUNARCRUSH_TRANSITION_SEC = 86_400;

/**
 * LunarCrush carries the most weight: it counts distinct creators (one account posting a hundred
 * times counts once an hour) across six networks after its own spam filtering. Bluesky carries the
 * least of the attention sources: anyone can post there for free, and on a quiet trend a hundred
 * posts from one account would otherwise move the index by several points. GDELT carries little:
 * its exact-phrase counts are single digits for most topics outside the news, and its API answers
 * shared server addresses only now and then, so at a higher weight every reading it came back with
 * stepped an index by a quarter or more (Star Wars: Starfighter, 74.7 to 51.1 on 2026-12-04, on one
 * article). Twenty thousand creators a day saturate LunarCrush (the busiest topics of December 2026
 * reached that).
 */
export const METHOD: Method = {
  lunarcrush: { weight: 0.6, clip: 200_000, saturation: 20_000, maxAgeSec: AGE.lunarcrush },
  bluesky: { weight: 0.2, clip: 10_000, saturation: 1_000, maxAgeSec: AGE.bluesky },
  gdelt: { weight: 0.15, clip: 20_000, saturation: 3_000, maxAgeSec: AGE.gdelt },
  wikipedia: { weight: 0.25, clip: 5_000_000, saturation: 150_000, maxAgeSec: AGE.wikipedia },
  hn: { weight: 0.15, clip: 5_000, saturation: 300, maxAgeSec: AGE.hn },
  nansen: { weight: 0.2, scaleUsd: 500_000, maxAgeSec: AGE.nansen, minConfirmNetflowUsd: 100_000 },
  minSources: 2,
  maxShare: 0.5,
  fadeShare: 0.25,
  transition: { fromSec: LUNARCRUSH_TRANSITION_FROM_SEC, toSec: LUNARCRUSH_TRANSITION_FROM_SEC + LUNARCRUSH_TRANSITION_SEC, previous: METHOD_BEFORE_LUNARCRUSH },
};

/** One source's latest reading as the backend's /v1/oracle/measurements reports it. */
export interface Reading {
  value: number;
  windowSec: number;
  /** Unix seconds: the end of the counted window. */
  observedAt: number;
  /** What the reading counted, so a signer can count it again (see readings.ts). */
  ref?: Record<string, unknown> | null;
}

export type Readings = Partial<Record<SourceName, Reading | null>>;

export interface Measurement {
  /** Index points (0 to 100), or null when fewer than `minSources` attention sources are live. */
  points: number | null;
  /** Net smart-money flow (USD, 24 h) for crypto, or null. */
  netflowUsd: number | null;
  /** Which sources counted, for the run log. */
  sources: SourceName[];
  /** Each counted source's share of the index (they sum to 1); empty when `points` is null. */
  shares: Partial<Record<SourceName, number>>;
}

/** The registry stores index values with 6 decimals: 1_000_000 is one point. */
export const INDEX_UNITS_PER_POINT = 1_000_000;
/** 0.01 points, the registry minimum. */
export const MIN_INDEX_UNITS = 10_000n;
export const MAX_POINTS = 100;

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Normalizes a non-negative count: clip outliers at `clip`, then log-scale so `saturation` maps to 1. */
export function normalizeCount(x: number, clip: number, saturation: number): number {
  if (!Number.isFinite(x) || x <= 0) return 0;
  return clamp01(Math.log1p(Math.min(x, clip)) / Math.log1p(saturation));
}

/** Normalizes a signed USD flow to [0, 1] around 0.5 with a tanh response of width `scaleUsd`. */
export function normalizeFlow(netflowUsd: number, scaleUsd: number): number {
  if (!Number.isFinite(netflowUsd)) return 0.5;
  return clamp01(0.5 + 0.5 * Math.tanh(netflowUsd / scaleUsd));
}

/**
 * A reading's weight factor at `ageSec`: 1 until the last `fadeShare` of its window, then falling
 * linearly to 0 at `maxAgeSec`, so a reading leaves the index gradually instead of at a known
 * instant. A reading from the future (a clock a few seconds ahead) counts in full.
 */
export function fadeFactor(ageSec: number, maxAgeSec: number, fadeShare: number): number {
  if (!Number.isFinite(ageSec) || ageSec > maxAgeSec) return 0;
  const fade = maxAgeSec * fadeShare;
  if (fade <= 0 || ageSec <= maxAgeSec - fade) return 1;
  return clamp01((maxAgeSec - ageSec) / fade);
}

export interface Component {
  source: SourceName;
  /** Normalized value in [0, 1]. */
  value: number;
  weight: number;
}

/**
 * Each component's share of the mean: its weight over the total, except that no share may exceed
 * `maxShare`; a capped component's excess goes to the others in proportion to their weights
 * (water-filling, so the result is continuous in every weight). With fewer components than
 * `1 / maxShare`, the cap cannot hold and the shares are equal.
 */
export function cappedShares(weights: readonly number[], maxShare: number): number[] {
  const n = weights.length;
  if (n === 0) return [];
  if (n * maxShare <= 1) return weights.map(() => 1 / n);
  const shares = new Array<number>(n).fill(0);
  const capped = new Array<boolean>(n).fill(false);
  let budget = 1;
  for (;;) {
    const free = weights.reduce((a, w, i) => (capped[i] ? a : a + w), 0);
    let changed = false;
    for (let i = 0; i < n; i++) {
      if (capped[i]) continue;
      shares[i] = free > 0 ? (budget * weights[i]!) / free : budget / weights.filter((_, k) => !capped[k]).length;
      if (shares[i]! > maxShare + 1e-12) {
        capped[i] = true;
        shares[i] = maxShare;
        changed = true;
      }
    }
    if (!changed) return shares;
    budget = 1 - capped.reduce((a, c) => (c ? a + maxShare : a), 0);
  }
}

/** The capped weighted mean in points (0 to 100), with each component's share. */
export function cappedMean(components: readonly Component[], maxShare: number): { points: number; shares: number[] } {
  const shares = cappedShares(
    components.map((c) => c.weight),
    maxShare,
  );
  return { points: MAX_POINTS * components.reduce((a, c, i) => a + shares[i]! * clamp01(c.value), 0), shares };
}

const fresh = (r: Reading | null | undefined) => (r && Number.isFinite(r.value) && Number.isFinite(r.observedAt) ? r : null);

/**
 * A trend's index from its sources' latest readings at `observedAt`.
 *
 * - LunarCrush, GDELT, Wikipedia and Bluesky are the attention sources: each reading is clipped,
 *   log-scaled to [0, 1] and weighted, its weight fading over the last part of its window.
 * - Fewer than `minSources` of them live: no measurement (null), so the trend is not reported and
 *   its index holds until the registry's own staleness rules pause it.
 * - Nansen's smart-money flow joins as one more component for crypto (it never counts toward the minimum).
 * - No component carries more than `maxShare` of the mean (fade first, then the cap).
 * - Hacker News is a boost: it joins only when the mean with it is higher than without it.
 * - A source whose weight is zero is left out (it does not count toward the minimum either).
 * - During a transition the index moves linearly from the previous method's to this one's; a trend
 *   only one of them can measure takes that one's.
 */
export function measure(readings: Readings, crypto: boolean, observedAt: number, m: Method = METHOD): Measurement {
  const t = m.transition;
  if (!t || observedAt >= t.toSec) return measureWith(readings, crypto, observedAt, m);
  const before = measureWith(readings, crypto, observedAt, t.previous);
  if (observedAt <= t.fromSec) return before;
  const after = measureWith(readings, crypto, observedAt, m);
  if (before.points === null) return after;
  if (after.points === null) return before;
  const f = (observedAt - t.fromSec) / (t.toSec - t.fromSec);
  const shares: Partial<Record<SourceName, number>> = {};
  for (const [s, v] of Object.entries(before.shares)) shares[s as SourceName] = (1 - f) * v;
  for (const [s, v] of Object.entries(after.shares)) shares[s as SourceName] = (shares[s as SourceName] ?? 0) + f * v;
  return {
    points: Math.round(((1 - f) * before.points + f * after.points) * 100) / 100,
    netflowUsd: after.netflowUsd,
    sources: [...new Set([...before.sources, ...after.sources])],
    shares,
  };
}

function measureWith(readings: Readings, crypto: boolean, observedAt: number, m: Method): Measurement {
  const components: Component[] = [];
  for (const name of ATTENTION_SOURCES) {
    const s = m[name];
    const r = fresh(readings[name]);
    const f = r && s.weight > 0 ? fadeFactor(observedAt - r.observedAt, s.maxAgeSec, m.fadeShare) : 0;
    if (r && f > 0) components.push({ source: name, value: normalizeCount(r.value, s.clip, s.saturation), weight: s.weight * f });
  }
  const flowReading = crypto ? fresh(readings.nansen) : null;
  const flowFactor = flowReading ? fadeFactor(observedAt - flowReading.observedAt, m.nansen.maxAgeSec, m.fadeShare) : 0;
  const netflowUsd = flowReading && flowFactor > 0 ? flowReading.value : null;
  if (components.length < m.minSources) return { points: null, netflowUsd, sources: [], shares: {} };
  if (netflowUsd !== null) components.push({ source: "nansen", value: normalizeFlow(netflowUsd, m.nansen.scaleUsd), weight: m.nansen.weight * flowFactor });
  let best = { all: components, ...cappedMean(components, m.maxShare) };
  const hn = fresh(readings.hn);
  const hnFactor = hn ? fadeFactor(observedAt - hn.observedAt, m.hn.maxAgeSec, m.fadeShare) : 0;
  if (hn && hnFactor > 0) {
    const all = [...components, { source: "hn" as const, value: normalizeCount(hn.value, m.hn.clip, m.hn.saturation), weight: m.hn.weight * hnFactor }];
    const boosted = cappedMean(all, m.maxShare);
    if (boosted.points > best.points) best = { all, ...boosted };
  }
  const shares: Partial<Record<SourceName, number>> = {};
  for (let i = 0; i < best.all.length; i++) shares[best.all[i]!.source] = best.shares[i]!;
  return { points: Math.round(best.points * 100) / 100, netflowUsd, sources: best.all.map((c) => c.source), shares };
}

/** Points to registry units, rounded to 0.01 points and kept inside the registry bounds. */
export function toIndexUnits(points: number): bigint {
  const hundredths = Math.round(Math.min(Math.max(points, 0), MAX_POINTS) * 100);
  const units = BigInt(hundredths) * BigInt(INDEX_UNITS_PER_POINT / 100);
  return units < MIN_INDEX_UNITS ? MIN_INDEX_UNITS : units;
}

export function unitsToPoints(units: bigint): number {
  return Number(units) / INDEX_UNITS_PER_POINT;
}
