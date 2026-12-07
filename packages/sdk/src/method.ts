// The attention index method: how the readings of a trend's sources become its 0 to 100 index
// (apps/oracle/docs/index-method.md). The coordinator, every signer and the enclave all import this
// one module, so they cannot compute differently; changing anything here is a method change that
// the coordinator, the five signer hosts and the enclave (a new image, so a new key) take together.
// Pure and deterministic, so anyone can recompute a reported value from the published readings.
// A trend's index depends on its readings, the observation time and the trend's listing time: trends
// listed from WIDE_SCALE_FROM_SEC on are measured against wider saturation points (`listedFrom`).
import { SOURCE_MAX_AGE_SEC as AGE, type AttentionSource } from "./sources";

export type SourceName = AttentionSource;

/** Sources that measure attention on their own; a measurement needs `minSources` of them. */
export const ATTENTION_SOURCES = ["lunarcrush", "gdelt", "wikipedia", "bluesky"] as const satisfies readonly SourceName[];

export interface CountSource {
  weight: number;
  clip: number;
  saturation: number;
  maxAgeSec: number;
  /**
   * Counts are divided by this before the log scale (1 when unset): with 10, the first ten in a window
   * weigh about as much as the next ninety, instead of the first one as much as the next thousand,
   * so a few posts on a trend nobody discusses move it little.
   */
  scale?: number;
  /** The largest share of an index this source may carry, below the method's `maxShare` (unset: that one), even beside a single other source. */
  maxShare?: number;
  /** Readings whose window ended before this time (unix seconds) counted something else and never count under this method. */
  fromSec?: number;
  /**
   * The wider scale: a trend listed at or after `fromSec` (unix seconds, its listing's observation time,
   * which the registry keeps as the slot's `created_at`) is measured against `saturation` here instead
   * of the one above. Every trend listed before keeps the one above, value for value, so a wider scale
   * never moves an open position on an existing trend. `clip` stays at or above both saturations.
   */
  listedFrom?: { fromSec: number; saturation: number };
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
  /** The last part of each source's age window over which a reading's weight falls linearly to zero (methods with `heldFromSec` null). */
  fadeShare: number;
  /**
   * When set (unix seconds), readings neither fade nor expire with age: a reading counts in full until
   * its source sends a newer one, so an index moves only when a new reading arrives, never with the
   * clock alone. A move the clock makes is known ahead to anyone who reads the published readings, and
   * perps fill at the next report, so a fade could be traded before it happened. A reading that had
   * already left its window (`maxAgeSec`) at this time never counts. Null: readings fade over the last
   * `fadeShare` of their window and leave at `maxAgeSec`.
   */
  heldFromSec: number | null;
  /**
   * When this method took over from the previous one: until `fromSec` the index is the previous
   * method's (with its own transitions), from `toSec` this one's, and in between it moves linearly
   * from one to the other. With `fromSec` equal to `toSec` the change is a step at one report, taken
   * with perp opens and new series paused across it (SECURITY.md). Every signer and the enclave run
   * the same rule, so hosts can take a new method one at a time before its switch. Null for the first.
   */
  transition: { fromSec: number; toSec: number; previous: Method } | null;
}

/**
 * The method until 2026-12-04: Bluesky at 0.35 and GDELT at 0.3 beside Wikipedia, with no LunarCrush
 * reading (weight 0 leaves a source out). Kept so every value reported under it, and during the day
 * that blended it into METHOD_LUNARCRUSH, can still be recomputed.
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
  heldFromSec: null,
  transition: null,
};

/** When the move to LunarCrush starts (unix seconds), and how long it takes. */
export const LUNARCRUSH_TRANSITION_FROM_SEC = Date.UTC(2026, 11, 4, 6, 0, 0) / 1000;
export const LUNARCRUSH_TRANSITION_SEC = 86_400;

/**
 * The method from 2026-12-04 to the switch to held readings: LunarCrush carries the most weight (it
 * counts distinct creators, one account posting a hundred times counts once an hour, across six
 * networks after its own spam filtering), Bluesky the least of the attention sources (anyone can post
 * there for free), GDELT little; readings fade over the last quarter of their window. Kept so every
 * reported value before the switch can still be recomputed.
 */
export const METHOD_LUNARCRUSH: Method = {
  lunarcrush: { weight: 0.6, clip: 200_000, saturation: 20_000, maxAgeSec: AGE.lunarcrush },
  bluesky: { weight: 0.2, clip: 10_000, saturation: 1_000, maxAgeSec: AGE.bluesky },
  gdelt: { weight: 0.15, clip: 20_000, saturation: 3_000, maxAgeSec: AGE.gdelt },
  wikipedia: { weight: 0.25, clip: 5_000_000, saturation: 150_000, maxAgeSec: AGE.wikipedia },
  hn: { weight: 0.15, clip: 5_000, saturation: 300, maxAgeSec: AGE.hn },
  nansen: { weight: 0.2, scaleUsd: 500_000, maxAgeSec: AGE.nansen, minConfirmNetflowUsd: 100_000 },
  minSources: 2,
  maxShare: 0.5,
  fadeShare: 0.25,
  heldFromSec: null,
  transition: { fromSec: LUNARCRUSH_TRANSITION_FROM_SEC, toSec: LUNARCRUSH_TRANSITION_FROM_SEC + LUNARCRUSH_TRANSITION_SEC, previous: METHOD_BEFORE_LUNARCRUSH },
};

/** When readings start to be held until replaced (unix seconds): one report switches, with perp opens and new series paused across it. */
export const HELD_READINGS_FROM_SEC = Date.UTC(2026, 11, 6, 10, 0, 0) / 1000;

/**
 * The method in force. Readings are held until their source sends a newer one (`heldFromSec`), so the
 * index changes only with new readings. GDELT is out (weight 0): through shared server addresses its
 * API answered only now and then, and the batches it did answer often counted a tenth of the day
 * before for every topic at once (Taylor Swift 83 articles, then 7), which moved indexes by points
 * on no change in attention. The weights are otherwise METHOD_LUNARCRUSH's; at the switch the index
 * steps from that method's value to this one's in one report.
 */
export const METHOD_HELD: Method = {
  lunarcrush: { weight: 0.6, clip: 200_000, saturation: 20_000, maxAgeSec: AGE.lunarcrush },
  bluesky: { weight: 0.2, clip: 10_000, saturation: 1_000, maxAgeSec: AGE.bluesky },
  gdelt: { weight: 0, clip: 20_000, saturation: 3_000, maxAgeSec: AGE.gdelt },
  wikipedia: { weight: 0.25, clip: 5_000_000, saturation: 150_000, maxAgeSec: AGE.wikipedia },
  hn: { weight: 0.15, clip: 5_000, saturation: 300, maxAgeSec: AGE.hn },
  nansen: { weight: 0.2, scaleUsd: 500_000, maxAgeSec: AGE.nansen, minConfirmNetflowUsd: 100_000 },
  minSources: 2,
  maxShare: 0.5,
  fadeShare: 0.25,
  heldFromSec: HELD_READINGS_FROM_SEC,
  transition: { fromSec: HELD_READINGS_FROM_SEC, toSec: HELD_READINGS_FROM_SEC, previous: METHOD_LUNARCRUSH },
};

/** When Bluesky readings start to count distinct authors instead of posts (unix seconds): one report switches, with trading paused across it. */
export const BLUESKY_AUTHORS_FROM_SEC = Date.UTC(2026, 11, 6, 14, 0, 0) / 1000;

/**
 * Trends listed at or after this time (unix seconds, compared with a listing's observation time) are
 * measured on the wider scale (`WIDE_SCALE`). A placeholder far ahead until the rollout sets the date:
 * the coordinator, every signer host and the enclave must all run it before then.
 */
export const WIDE_SCALE_FROM_SEC = Date.UTC(2099, 0, 1) / 1000;

/**
 * The wider scale's saturation points, calibrated on the 25 live trends of 2026-12-07 (index-method.md):
 * the most-discussed trends stood at 88 to 96 because LunarCrush saturated at 20,000 creators a day
 * (Fortnite read 59,633, Donald Trump 45,671) and Wikipedia neared 150,000 views (Warren Buffett
 * 134,235, Jensen Huang 83,070). At 100,000 creators and 300,000 views the eleven above 88 spread over
 * 81 to 92, the others come down by 0.7 to 7.4 points (a log scale shrinks every unsaturated component
 * by the same ratio), and the week's busiest readings (61,168 creators, 175,820 views) sit at 0.96 of
 * the scale with room above them. Bluesky stays at 1,000 people, where its count stops (readings.ts
 * `BLUESKY_AUTHORS_CAP`), and Hacker News, a boost, at 300 (a higher point moved no trend's place).
 */
export const WIDE_SCALE = { fromSec: WIDE_SCALE_FROM_SEC, lunarcrush: 100_000, wikipedia: 300_000 } as const;

/**
 * The method in force. Readings are held until their source sends a newer one, as in METHOD_HELD.
 * Bluesky counts distinct authors, not posts (readings.ts `countBlueskyAuthors`): until then one
 * account posting twice moved a trend nobody posts about by two to four points, and a hundred posts
 * by fifteen (review of 2026-12-06). Its counts are taken in units of ten authors, so a first few
 * authors weigh little, and it carries at most a quarter of any index, also beside a single other
 * source. Bluesky readings from before the switch counted posts and do not count under it.
 * Trends listed from WIDE_SCALE_FROM_SEC on are measured against WIDE_SCALE's saturation points
 * (`listedFrom`); every trend listed before is measured exactly as before.
 */
export const METHOD: Method = {
  ...METHOD_HELD,
  lunarcrush: { ...METHOD_HELD.lunarcrush, listedFrom: { fromSec: WIDE_SCALE.fromSec, saturation: WIDE_SCALE.lunarcrush } },
  bluesky: { weight: 0.2, clip: 1_000, saturation: 1_000, scale: 10, maxShare: 0.25, fromSec: BLUESKY_AUTHORS_FROM_SEC, maxAgeSec: AGE.bluesky },
  wikipedia: { ...METHOD_HELD.wikipedia, listedFrom: { fromSec: WIDE_SCALE.fromSec, saturation: WIDE_SCALE.wikipedia } },
  transition: { fromSec: BLUESKY_AUTHORS_FROM_SEC, toSec: BLUESKY_AUTHORS_FROM_SEC, previous: METHOD_HELD },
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

/** Normalizes a non-negative count: clip outliers at `clip`, then log-scale (counts in units of `scale`) so `saturation` maps to 1. */
export function normalizeCount(x: number, clip: number, saturation: number, scale = 1): number {
  if (!Number.isFinite(x) || x <= 0) return 0;
  return clamp01(Math.log1p(Math.min(x, clip) / scale) / Math.log1p(saturation / scale));
}

/** The saturation a source measures a trend listed at `listedAt` (unix seconds) against: its wider one from `listedFrom` on, else its own. */
export function saturationFor(s: Pick<CountSource, "saturation" | "listedFrom">, listedAt: number): number {
  return s.listedFrom && listedAt >= s.listedFrom.fromSec ? s.listedFrom.saturation : s.saturation;
}

/** Whether a trend listed at `listedAt` is measured on the wider scale under method `m` (any of its sources' `listedFrom`). */
export function wideScale(listedAt: number, m: Method = METHOD): boolean {
  return ([...ATTENTION_SOURCES, "hn"] as const).some((s) => m[s].listedFrom !== undefined && listedAt >= m[s].listedFrom!.fromSec);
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
  /** This component's own cap on its share, below the method's (CountSource.maxShare). */
  maxShare?: number;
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

/**
 * Shares after each component's own cap (`caps[i]`, undefined for none): a component over its cap
 * keeps the cap and its excess goes to the uncapped components in proportion to their shares, even
 * past the method's cap (with two components that cap cannot hold anyway). Continuous in every share.
 */
export function ownCaps(shares: readonly number[], caps: ReadonlyArray<number | undefined>): number[] {
  const out = [...shares];
  const held = out.map((x, i) => caps[i] !== undefined && x > caps[i]!);
  if (!held.some(Boolean)) return out;
  const free = out.reduce((a, x, i) => (held[i] ? a : a + x), 0);
  if (free <= 0) return out;
  const excess = out.reduce((a, x, i) => (held[i] ? a + x - caps[i]! : a), 0);
  return out.map((x, i) => (held[i] ? caps[i]! : x + (excess * x) / free));
}

/** The capped weighted mean in points (0 to 100), with each component's share. */
export function cappedMean(components: readonly Component[], maxShare: number): { points: number; shares: number[] } {
  const shares = ownCaps(
    cappedShares(
      components.map((c) => c.weight),
      maxShare,
    ),
    components.map((c) => c.maxShare),
  );
  return { points: MAX_POINTS * components.reduce((a, c, i) => a + shares[i]! * clamp01(c.value), 0), shares };
}

const fresh = (r: Reading | null | undefined) => (r && Number.isFinite(r.value) && Number.isFinite(r.observedAt) ? r : null);

/**
 * A trend's index from its sources' latest readings at `observedAt`, for a trend listed at `listedAt`
 * (unix seconds: its listing's observation time, the registry slot's `created_at`; for a listing being
 * proposed, its own observation time).
 *
 * - LunarCrush, GDELT, Wikipedia and Bluesky are the attention sources: each reading is clipped,
 *   log-scaled to [0, 1] and weighted. It counts in full until its source sends a newer one
 *   (`heldFromSec`); under the earlier methods its weight faded over the last part of its window.
 * - A trend listed from a source's `listedFrom` time on is scaled against that source's wider
 *   saturation; a trend listed before keeps the source's own.
 * - Fewer than `minSources` of them live: no measurement (null), so the trend is not reported and
 *   its index holds until the registry's own staleness rules pause it.
 * - Nansen's smart-money flow joins as one more component for crypto (it never counts toward the minimum).
 * - No component carries more than `maxShare` of the mean (any fade first, then the cap).
 * - Hacker News is a boost: it joins only when the mean with it is higher than without it.
 * - A source whose weight is zero is left out (it does not count toward the minimum either).
 * - During a transition the index moves linearly from the previous method's to this one's (a step
 *   when the transition has no length); a trend only one of them can measure takes that one's.
 */
export function measure(readings: Readings, crypto: boolean, observedAt: number, listedAt: number, m: Method = METHOD): Measurement {
  const t = m.transition;
  if (!t || observedAt >= t.toSec) return measureWith(readings, crypto, observedAt, listedAt, m);
  const before = measure(readings, crypto, observedAt, listedAt, t.previous);
  if (observedAt <= t.fromSec) return before;
  const after = measureWith(readings, crypto, observedAt, listedAt, m);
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

/**
 * A reading's weight factor under method `m` at `observedAt`: with held readings, 1 for a reading that
 * was still inside its window when holding began and 0 for one that had left it; otherwise its fade.
 */
export function readingFactor(m: Method, maxAgeSec: number, r: Pick<Reading, "observedAt">, observedAt: number, fromSec?: number): number {
  if (fromSec !== undefined && r.observedAt < fromSec) return 0;
  if (m.heldFromSec !== null) return r.observedAt + maxAgeSec >= m.heldFromSec ? 1 : 0;
  return fadeFactor(observedAt - r.observedAt, maxAgeSec, m.fadeShare);
}

/**
 * Whether `source`'s reading `r` can count toward a trend's index reported at `observedAt` under
 * the method in force then (either side of a transition counts while one is under way). Signers
 * count again only readings that can count; the app marks the others as out of the blend.
 */
export function readingCounts(source: SourceName, r: Pick<Reading, "observedAt">, observedAt: number, m: Method = METHOD): boolean {
  const t = m.transition;
  if (t && observedAt < t.toSec) {
    const before = readingCounts(source, r, observedAt, t.previous);
    if (observedAt <= t.fromSec || before) return before;
  }
  const s = m[source];
  return s.weight > 0 && readingFactor(m, s.maxAgeSec, r, observedAt, "fromSec" in s ? s.fromSec : undefined) > 0;
}

/** The method in force at `observedAt`: an earlier one before its successor's switch (during a blend, the newer one). */
export function methodAt(observedAt: number, m: Method = METHOD): Method {
  const t = m.transition;
  return t && observedAt < t.toSec && observedAt <= t.fromSec ? methodAt(observedAt, t.previous) : m;
}

/**
 * Whether the method measures these readings at all at `observedAt` (at least `minSources` attention
 * sources count). The same for every listing time: a wider scale moves saturation points only, never
 * which readings count, so this needs no trend's listing time.
 */
export function measurable(readings: Readings, observedAt: number, m: Method = METHOD): boolean {
  return measure(readings, false, observedAt, Number.NEGATIVE_INFINITY, m).points !== null;
}

function measureWith(readings: Readings, crypto: boolean, observedAt: number, listedAt: number, m: Method): Measurement {
  const components: Component[] = [];
  for (const name of ATTENTION_SOURCES) {
    const s = m[name];
    const r = fresh(readings[name]);
    const f = r && s.weight > 0 ? readingFactor(m, s.maxAgeSec, r, observedAt, s.fromSec) : 0;
    if (r && f > 0) components.push({ source: name, value: normalizeCount(r.value, s.clip, saturationFor(s, listedAt), s.scale), weight: s.weight * f, ...(s.maxShare === undefined ? {} : { maxShare: s.maxShare }) });
  }
  const flowReading = crypto ? fresh(readings.nansen) : null;
  const flowFactor = flowReading ? readingFactor(m, m.nansen.maxAgeSec, flowReading, observedAt) : 0;
  const netflowUsd = flowReading && flowFactor > 0 ? flowReading.value : null;
  if (components.length < m.minSources) return { points: null, netflowUsd, sources: [], shares: {} };
  if (netflowUsd !== null) components.push({ source: "nansen", value: normalizeFlow(netflowUsd, m.nansen.scaleUsd), weight: m.nansen.weight * flowFactor });
  let best = { all: components, ...cappedMean(components, m.maxShare) };
  const hn = fresh(readings.hn);
  const hnFactor = hn ? readingFactor(m, m.hn.maxAgeSec, hn, observedAt) : 0;
  if (hn && hnFactor > 0) {
    const all = [...components, { source: "hn" as const, value: normalizeCount(hn.value, m.hn.clip, saturationFor(m.hn, listedAt), m.hn.scale), weight: m.hn.weight * hnFactor }];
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
