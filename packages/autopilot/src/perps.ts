import type { Side } from "./rules";

/**
 * Tredio's attention perps as Autopilot trades them. A perp is a long or a short on one trend's
 * attention index, at up to 3x, isolated margin, filled by the keeper at the first index a newer
 * oracle report sets (never at a value already known). One contract is worth 1 USDC per index
 * point, so a position's size in contracts times a move in points is its PnL in USDC.
 *
 * Every open and close is a request first; the fill comes at the next report, and a request whose
 * fill index is past its acceptable index is refunded rather than filled. These helpers mirror the
 * program (`programs/tredio/src/instructions/perps.rs`) closely enough to size and bound requests;
 * the program decides.
 */

/** The perps program's leverage cap (MAX_LEVERAGE_BPS 30,000). */
export const MAX_LEVERAGE = 3;
export const MAX_LEVERAGE_BPS = 30_000;
/** Fee on each fill, basis points of notional (taken from the margin when opening). */
export const TRADE_FEE_BPS = 10;
/** Smallest net margin an opening may leave, USDC. */
export const MIN_MARGIN_USDC = 1;
/** A request waits this long for a newer report before the keeper refunds it. */
export const REQUEST_TTL_SEC = 180;

/** Why the keeper refunded a request (the program's PerpRefunded reasons). */
export const REFUND_REASONS: Record<number, string> = {
  1: "no newer oracle report arrived before the request's deadline",
  2: "the index moved past the acceptable index",
  3: "the trend was no longer active",
  4: "the margin after the fee is below 1 USDC",
  5: "the size rounds to zero",
  6: "the side's open interest cap is reached",
  7: "the index was still catching up a clamped move in that direction",
};

/** Whole basis points of leverage, within the program's bounds. */
export function leverageBps(leverage: number): number {
  return Math.max(10_000, Math.min(MAX_LEVERAGE_BPS, Math.round(leverage * 10_000)));
}

/**
 * What an opening of `marginUsdc` (fee included) at `leverage` fills as at `indexPoints`: the
 * net margin, the fee, the notional and the size in contracts (USDC per index point).
 */
export function openTerms(marginUsdc: number, leverage: number, indexPoints: number): { netMarginUsdc: number; feeUsdc: number; notionalUsdc: number; size: number } {
  const bps = leverageBps(leverage);
  const net = (marginUsdc * 1e8) / (1e8 + bps * TRADE_FEE_BPS);
  const notional = (net * bps) / 10_000;
  return { netMarginUsdc: net, feeUsdc: marginUsdc - net, notionalUsdc: notional, size: indexPoints > 0 ? notional / indexPoints : 0 };
}

/**
 * The acceptable index of a request, in points. Opening a long and closing a short are ceilings;
 * opening a short and closing a long are floors. `slippagePct` null leaves a close unbounded (0 or
 * Infinity), so an exit is never refunded back into the position it is leaving.
 */
export function acceptableIndex(action: "open" | "close", side: Side, indexPoints: number, slippagePct: number | null): number {
  const ceiling = (action === "open") === (side === "long");
  if (slippagePct === null) return ceiling ? Number.POSITIVE_INFINITY : 0;
  const s = slippagePct / 100;
  return ceiling ? indexPoints * (1 + s) : Math.max(0, indexPoints * (1 - s));
}

/**
 * The positions to close for a reduction of `size`: whole positions, newest first, as long as the
 * closed size stays within what the reduction asks. The program closes positions whole, so a
 * reduction smaller than the newest position closes nothing until the leader goes further.
 */
export function positionsToClose<T extends { id: number; size: number }>(positions: readonly T[], size: number): T[] {
  const out: T[] = [];
  let closed = 0;
  for (const p of [...positions].sort((a, b) => b.id - a.id)) {
    if (closed + p.size > size * (1 + 1e-6)) continue;
    out.push(p);
    closed += p.size;
  }
  return out;
}
