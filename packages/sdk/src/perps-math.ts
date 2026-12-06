// The perps program's equity math, with the same integer rounding, so services can tell when a
// position is liquidatable or what it would pay without sending a transaction.
export const UWAD = 10n ** 18n;
export const ONE_USDC = 1_000_000n;
export const INDEX_UNITS = 1_000_000n;
export const MAINTENANCE_BPS = 1_000n;
export const FUNDING_RATE_AT_FULL_SKEW = 500_000_000_000n;

const divCeil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const mulDivFloor = (a: bigint, b: bigint, d: bigint) => (a * b) / d;
const mulDivCeil = (a: bigint, b: bigint, d: bigint) => divCeil(a * b, d);
const abs = (x: bigint) => (x < 0n ? -x : x);

export interface PerpMarketState {
  longQty: bigint;
  shortQty: bigint;
  cumLong: bigint;
  cumShort: bigint;
  lastTime: bigint;
  lastMark: bigint;
}

export interface PositionState {
  isLong: boolean;
  qty: bigint;
  entryIndex: bigint;
  margin: bigint;
  entryFunding: bigint;
}

/** Each side's open interest may reach the pool's cash times this, scaled by attention (perps.rs `OI_POOL_MULTIPLE`). */
export const OI_POOL_MULTIPLE = 2n;
/** The index at which attention scales the cap fully: the top of the 0 to 100 scale (`ATTENTION_REFERENCE_INDEX`). */
export const ATTENTION_REFERENCE_INDEX = 100n * INDEX_UNITS;
/** The least attention counts for, as a fraction of UWAD (`MIN_ATTENTION_FACTOR`): a fifth. */
export const MIN_ATTENTION_FACTOR = UWAD / 5n;

export const notional = (qty: bigint, index: bigint) => mulDivFloor(qty, index * ONE_USDC, UWAD * INDEX_UNITS);

/** The top of the index scale (registry.rs `MAX_INDEX`): no listing or report carries more than 100 points. */
export const MAX_INDEX = 100n * INDEX_UNITS;

/**
 * What one side of a trend's market holding `qty` could ask of the pool from `index`, in USDC, as
 * `execute_perp` measures it against the cap (perps.rs `exposure`): the shorts' notional, and for the
 * longs the larger of their notional and `qty` times the room to the top of the scale.
 */
export function exposure(isLong: boolean, qty: bigint, index: bigint): bigint {
  const held = notional(qty, index);
  if (!isLong) return held;
  const gain = notional(qty, index < MAX_INDEX ? MAX_INDEX - index : 0n);
  return gain > held ? gain : held;
}

/**
 * The notional (USDC) one more open on a side holding `heldQty` may add at `index` before the side's
 * exposure passes `cap` (an `oiCap`): the exposure left, converted at the side's rate (a long near the
 * bottom of the scale may add notional worth only index / (100 - index) of the exposure left).
 */
export function notionalRoom(cap: bigint, isLong: boolean, heldQty: bigint, index: bigint): bigint {
  const used = exposure(isLong, heldQty, index);
  if (cap <= used || index <= 0n) return 0n;
  const per = isLong && MAX_INDEX - index > index ? MAX_INDEX - index : index;
  return mulDivFloor(cap - used, index, per);
}

/**
 * The most notional (USDC) one side of a trend's perp may hold at `index`, as `execute_perp` checks an
 * open (perps.rs `oi_cap`): the pool's cash times 2, shared by the `live` trends (Active or Cooling, at
 * least one), times the index over 100 points (at least a fifth, at most the whole), and never above the
 * pool's `maxOiPerSide`. So each side's exposure across every trend stays within twice the pool's
 * cash at the fills. An open fills only if its side's `exposure` after it, at the fill index, is at
 * most this; otherwise it is refunded (reason 6).
 */
export function oiCap(poolCash: bigint, maxOiPerSide: bigint, index: bigint, live: number): bigint {
  const capped = index < ATTENTION_REFERENCE_INDEX ? index : ATTENTION_REFERENCE_INDEX;
  let factor = mulDivFloor(capped, UWAD, ATTENTION_REFERENCE_INDEX);
  if (factor < MIN_ATTENTION_FACTOR) factor = MIN_ATTENTION_FACTOR;
  const share = (poolCash * OI_POOL_MULTIPLE) / BigInt(Math.max(1, Math.floor(live)));
  const cap = mulDivFloor(share, factor, UWAD);
  return cap < maxOiPerSide ? cap : maxOiPerSide;
}

/** Trends sharing the perps pool, as the program counts them (`Registry::live_count`): slots Active (1) or Cooling (2). */
export function liveTrendCount(slots: ReadonlyArray<{ status: number }>): number {
  return slots.filter((s) => s.status === 1 || s.status === 2).length;
}

export function rate(longQty: bigint, shortQty: bigint): bigint {
  const total = longQty + shortQty;
  if (total === 0n || longQty === shortQty) return 0n;
  let r = mulDivFloor(abs(longQty - shortQty), FUNDING_RATE_AT_FULL_SKEW, total);
  if (r > FUNDING_RATE_AT_FULL_SKEW) r = FUNDING_RATE_AT_FULL_SKEW;
  return longQty > shortQty ? r : -r;
}

export function pendingCumulative(m: PerpMarketState, now: bigint): { cumLong: bigint; cumShort: bigint } {
  let { cumLong: cl, cumShort: cs } = m;
  if (m.lastTime === 0n || now <= m.lastTime) return { cumLong: cl, cumShort: cs };
  const r = rate(m.longQty, m.shortQty);
  if (r === 0n) return { cumLong: cl, cumShort: cs };
  // The larger side pays the rate per contract (rounded up); the smaller side receives the same rate
  // (rounded down), and the pool keeps the rest (perps.rs pending_cumulative).
  const paid = mulDivCeil(abs(r) * (now - m.lastTime), m.lastMark * ONE_USDC, INDEX_UNITS);
  const received = mulDivFloor(abs(r) * (now - m.lastTime), m.lastMark * ONE_USDC, INDEX_UNITS);
  if (r > 0n) {
    cl += paid;
    if (m.shortQty > 0n) cs -= received;
  } else {
    cs += paid;
    if (m.longQty > 0n) cl -= received;
  }
  return { cumLong: cl, cumShort: cs };
}

export function fundingOwed(qty: bigint, delta: bigint): bigint {
  return delta >= 0n ? mulDivCeil(qty, delta, UWAD * UWAD) : -mulDivFloor(qty, -delta, UWAD * UWAD);
}

export function pnl(p: PositionState, index: bigint): bigint {
  const mv = abs(index - p.entryIndex);
  const gain = index >= p.entryIndex === p.isLong;
  const d = UWAD * INDEX_UNITS;
  return gain ? mulDivFloor(p.qty * mv, ONE_USDC, d) : -mulDivCeil(p.qty * mv, ONE_USDC, d);
}

/** Equity, PnL and funding owed at `index` and `now`, as liquidation computes them. */
export function equity(p: PositionState, m: PerpMarketState, index: bigint, now: bigint) {
  const cum = pendingCumulative(m, now);
  const funding = fundingOwed(p.qty, (p.isLong ? cum.cumLong : cum.cumShort) - p.entryFunding);
  const profit = pnl(p, index);
  return { equity: p.margin + profit - funding, pnl: profit, funding };
}

export function liquidatable(p: PositionState, m: PerpMarketState, index: bigint, now: bigint): boolean {
  return equity(p, m, index, now).equity < (notional(p.qty, index) * MAINTENANCE_BPS) / 10_000n;
}

/** The index at which equity meets maintenance (a guide for the app; rounding is ignored). */
export function liquidationIndex(p: PositionState, funding = 0n): bigint {
  if (p.qty === 0n) return 0n;
  const bw = (p.margin - funding) * UWAD;
  const qe = p.qty * p.entryIndex;
  const i = p.isLong ? (qe - bw) / ((p.qty * 9_000n) / 10_000n) : (bw + qe) / ((p.qty * 11_000n) / 10_000n);
  return i < 0n ? 0n : i;
}
