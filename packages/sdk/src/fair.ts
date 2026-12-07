// The attention-implied value of an Up token, in floating point, with the same model the program
// anchors session orders to (`math::up_probability_wad_with`): with probability exp(-lambda tau) the index
// does not change again before expiry and Up wins exactly when it is already above the opening;
// otherwise the index diffuses in log terms with drift mu and Up wins with probability
// N((ln(I / I0) + mu tau) / (sigma sqrt(tau))). Ties go Down, and the result is bounded to [0.02, 0.98].
// Close enough to the program's integer math (within 1e-6) to quote around; the program itself decides
// the anchored bounds. The parameters are the registry's (`registryExtensionOf(...).fair`); without them,
// today's constants.

/** Log-variance per second while the index moves: about 60% daily volatility (0.36 a day). */
export const VARIANCE_PER_SEC = 0.36 / 86_400;
/** Index changes per second: one every ten minutes. */
export const CHANGES_PER_SEC = 1 / 600;
export const MIN_PROBABILITY = 0.02;
export const MAX_PROBABILITY = 0.98;

/** The fair-value model's parameters, per second: log-variance, index changes and log drift. */
export interface FairParams {
  variancePerSec: number;
  changesPerSec: number;
  driftPerSec: number;
}

/** Today's constants, which the registry's parameters default to (no drift). */
export const DEFAULT_FAIR_PARAMS: FairParams = { variancePerSec: VARIANCE_PER_SEC, changesPerSec: CHANGES_PER_SEC, driftPerSec: 0 };

/** Standard normal CDF, Abramowitz and Stegun 7.1.26 (the program's approximation). */
export function normCdf(z: number): number {
  if (z >= 10) return 1;
  if (z <= -10) return 0;
  const a = Math.abs(z);
  const t = 1 / (1 + (0.3275911 * a) / Math.SQRT2);
  const poly = ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = Math.max(0, 1 - poly * Math.exp(-(a * a) / 2));
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

function diffuse(index: number, opening: number, tau: number, f: FairParams): number {
  if (opening <= 0) return index <= 0 ? 0 : 1;
  if (index <= 0) return 0;
  const x = Math.log(index / opening) + f.driftPerSec * tau;
  const sd = Math.sqrt(f.variancePerSec * tau);
  if (sd === 0) return x > 0 ? 1 : 0;
  return normCdf(x / sd);
}

/**
 * The probability that Up wins. `index` and `opening` are in the same units (raw 6-decimal index
 * units or points); `tauSec` is the time to expiry; `params` the registry's fair-value parameters.
 */
export function upProbability(index: number, opening: number, tauSec: number, params: FairParams = DEFAULT_FAIR_PARAMS): number {
  const above = index > opening ? 1 : 0;
  const tau = Math.max(0, tauSec);
  let p: number;
  if (tau === 0) p = above;
  else {
    const stay = Math.exp(-Math.min(params.changesPerSec * tau, 46));
    p = stay * above + (1 - stay) * diffuse(index, opening, tau, params);
  }
  return Math.min(MAX_PROBABILITY, Math.max(MIN_PROBABILITY, p));
}

/** Fair prices of Up and Down in USDC per token. */
export function fairPrices(index: number, opening: number, tauSec: number, params: FairParams = DEFAULT_FAIR_PARAMS): { up: number; down: number } {
  const up = upProbability(index, opening, tauSec, params);
  return { up, down: 1 - up };
}
