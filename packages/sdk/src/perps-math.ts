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

export const notional = (qty: bigint, index: bigint) => mulDivFloor(qty, index * ONE_USDC, UWAD * INDEX_UNITS);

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
  const per = mulDivCeil(abs(r) * (now - m.lastTime), m.lastMark * ONE_USDC, INDEX_UNITS);
  if (r > 0n) {
    cl += per;
    if (m.shortQty > 0n) cs -= mulDivFloor(per, m.longQty, m.shortQty);
  } else {
    cs += per;
    if (m.longQty > 0n) cl -= mulDivFloor(per, m.shortQty, m.longQty);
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
