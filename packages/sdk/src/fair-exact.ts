/**
 * The attention-implied value of an Up token and the anchored band a session key's orders must stay
 * inside, computed exactly as the program does (programs/tredio/src/math.rs and book.rs): the same
 * 18-decimal integer arithmetic, truncating where Rust truncates, under the registry's fair-value
 * parameters (`FairParamsWad`; today's constants until the admin sets them).
 */

const WAD = 10n ** 18n;
const LN2 = 693_147_180_559_945_309n;
export const VARIANCE_PER_SEC_WAD = 360_000_000_000_000_000n / 86_400n;
export const CHANGES_PER_SEC_WAD = WAD / 600n;
const MIN_PROBABILITY_WAD = 20_000_000_000_000_000n;

/** The fair-value model's parameters in WAD per second (math.rs `FairParams`). */
export interface FairParamsWad {
  variancePerSecWad: bigint;
  changesPerSecWad: bigint;
  driftPerSecWad: bigint;
}

/** Today's constants (no drift): what the registry's zero parameters mean. */
export const DEFAULT_FAIR_PARAMS_WAD: FairParamsWad = { variancePerSecWad: VARIANCE_PER_SEC_WAD, changesPerSecWad: CHANGES_PER_SEC_WAD, driftPerSecWad: 0n };

/** The parameters as the registry's extension stores them, 0 standing for today's constant (`FairParams::from_ext`). */
export function fairParamsFromExt(variancePerSecWad: bigint, changesPerSecWad: bigint, driftPerSecWad: bigint): FairParamsWad {
  return {
    variancePerSecWad: variancePerSecWad === 0n ? VARIANCE_PER_SEC_WAD : variancePerSecWad,
    changesPerSecWad: changesPerSecWad === 0n ? CHANGES_PER_SEC_WAD : changesPerSecWad,
    driftPerSecWad,
  };
}

/** The same parameters for the floating-point model (`fair.ts`). */
export function fairParamsFloat(p: FairParamsWad): { variancePerSec: number; changesPerSec: number; driftPerSec: number } {
  return { variancePerSec: Number(p.variancePerSecWad) / 1e18, changesPerSec: Number(p.changesPerSecWad) / 1e18, driftPerSec: Number(p.driftPerSecWad) / 1e18 };
}
const MAX_PROBABILITY_WAD = 980_000_000_000_000_000n;
/** A session's order may fill at most 0.10 USDC away from the fair value. */
export const MAX_DEVIATION = 100_000n;
const TICK = 1_000n;
const MIN_TICK = 1n;
const MAX_TICK = 999n;

const abs = (x: bigint) => (x < 0n ? -x : x);

export function expWad(x: bigint): bigint {
  if (x < -41_446_531_673_892_822_312n) return 0n;
  if (x > 47n * WAD) throw new Error("exp overflow");
  const k = x >= 0n ? (x + LN2 / 2n) / LN2 : (x - LN2 / 2n) / LN2;
  const r = x - k * LN2;
  let term = WAD;
  let sum = WAD;
  for (let n = 1n; n <= 24n; n++) {
    term = (term * r) / WAD / n;
    if (term === 0n) break;
    sum += term;
  }
  return k >= 0n ? sum << k : sum >> -k;
}

export function lnWad(x: bigint): bigint {
  if (x <= 0n) throw new Error("ln of a non-positive value");
  let k = 0n;
  let m = x;
  while (m >= 2n * WAD) {
    m >>= 1n;
    k += 1n;
  }
  while (m < WAD) {
    m <<= 1n;
    k -= 1n;
  }
  const z = ((m - WAD) * WAD) / (m + WAD);
  const z2 = (z * z) / WAD;
  let term = z;
  let sum = z;
  let n = 1n;
  for (;;) {
    term = (term * z2) / WAD;
    n += 2n;
    const add = term / n;
    if (add === 0n) break;
    sum += add;
  }
  return k * LN2 + 2n * sum;
}

export function normCdfWad(z: bigint): bigint {
  const P = 327_591_100_000_000_000n;
  const A1 = 254_829_592_000_000_000n;
  const A2 = -284_496_736_000_000_000n;
  const A3 = 1_421_413_741_000_000_000n;
  const A4 = -1_453_152_027_000_000_000n;
  const A5 = 1_061_405_429_000_000_000n;
  const SQRT2 = 1_414_213_562_373_095_049n;
  if (z >= 10n * WAD) return WAD;
  if (z <= -10n * WAD) return 0n;
  const a = abs(z);
  const t = (WAD * WAD) / (WAD + (P * a) / SQRT2);
  let s = A4 + (t * A5) / WAD;
  s = A3 + (t * s) / WAD;
  s = A2 + (t * s) / WAD;
  s = A1 + (t * s) / WAD;
  const poly = (t * s) / WAD;
  let erf = WAD - (poly * expWad(-((a * a) / WAD / 2n))) / WAD;
  if (erf < 0n) erf = 0n;
  return z >= 0n ? (WAD + erf) / 2n : (WAD - erf) / 2n;
}

export function isqrt(x: bigint): bigint {
  if (x < 2n) return x;
  let r = 1n << BigInt(Math.ceil(x.toString(2).length / 2));
  for (;;) {
    const next = (r + x / r) / 2n;
    if (next >= r) return r;
    r = next;
  }
}

function diffuse(index: bigint, opening: bigint, tau: bigint, f: FairParamsWad): bigint {
  if (opening === 0n) return index === 0n ? 0n : WAD;
  if (index === 0n) return 0n;
  const x = lnWad((index * WAD) / opening) + f.driftPerSecWad * tau;
  const sd = isqrt(f.variancePerSecWad * tau * WAD);
  if (sd === 0n) return x > 0n ? WAD : 0n;
  return normCdfWad((x * WAD) / sd);
}

/** The probability (18 decimals) that Up wins: the index ends strictly above the opening index. */
export function upProbabilityWad(index: bigint, opening: bigint, tauSecs: bigint, params: FairParamsWad = DEFAULT_FAIR_PARAMS_WAD): bigint {
  const above = index > opening ? WAD : 0n;
  let p: bigint;
  if (tauSecs <= 0n) p = above;
  else {
    let decay = params.changesPerSecWad * tauSecs;
    if (decay > 46n * WAD) decay = 46n * WAD;
    const stay = expWad(-decay);
    p = (stay * above + (WAD - stay) * diffuse(index, opening, tauSecs, params)) / WAD;
  }
  return p < MIN_PROBABILITY_WAD ? MIN_PROBABILITY_WAD : p > MAX_PROBABILITY_WAD ? MAX_PROBABILITY_WAD : p;
}

/** The fair price of one Up token in USDC units (6 decimals); Down is 1 USDC minus it. */
export function fairUpUsdc(index: bigint, opening: bigint, tauSecs: bigint, params: FairParamsWad = DEFAULT_FAIR_PARAMS_WAD): bigint {
  return upProbabilityWad(index, opening, tauSecs, params) / 1_000_000_000_000n;
}

/** The worst tick a session's buy may fill at: fair + 0.10, rounded down to a tick, at most 999. */
export function anchoredBuyTick(fair: bigint): number {
  const t = (fair + MAX_DEVIATION) / TICK;
  return Number(t > MAX_TICK ? MAX_TICK : t);
}

/** The worst tick a session's sell may fill at: fair - 0.10, rounded up to a tick, at least 1. */
export function anchoredSellTick(fair: bigint): number {
  const low = fair > MAX_DEVIATION ? fair - MAX_DEVIATION : 0n;
  const t = (low + TICK - 1n) / TICK;
  return Number(t < MIN_TICK ? MIN_TICK : t);
}
