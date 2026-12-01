/**
 * Up and Down orders on a series' book as a session key may place them. The book trades in ticks of
 * 0.001 USDC (1 to 999) and lots of 0.001 token; orders a session key places are anchored: they may
 * not fill more than 0.10 USDC from the attention-implied value of the side (`upProbability` in
 * `@tredio/sdk`). These mirror the program's `anchored_limit` so an order is priced inside the band
 * before it is sent.
 */

export const TICK_USDC = 0.001;
export const MIN_TICK = 1;
export const MAX_TICK = 999;
/** The anchor's band: 0.10 USDC either side of fair. */
export const MAX_DEVIATION_USDC = 0.1;
/** Lots of 0.001 token, in 6-decimal units. */
export const LOT_UNITS = 1_000n;

export type BookSide = "up" | "down";
export type BookDir = "buy" | "sell";
export type TimeInForce = "gtc" | "postOnly" | "ioc";
export const SIDE_CODE: Record<BookSide, number> = { up: 0, down: 1 };
export const DIR_CODE: Record<BookDir, number> = { buy: 0, sell: 1 };
export const TIF_CODE: Record<TimeInForce, number> = { gtc: 0, postOnly: 1, ioc: 2 };

/**
 * The worst tick an anchored order may fill at, with `fairUnits` the side's fair value in 6-decimal
 * USDC units: a buy pays at most fair + 0.10 (rounded down to a tick), a sell gets at least
 * fair - 0.10 (rounded up); a requested tick can only tighten it.
 */
export function anchoredLimit(dir: BookDir, fairUnits: number, requested: number): number {
  const dev = 100_000;
  if (dir === "buy") return Math.min(Math.min(Math.floor((fairUnits + dev) / 1_000), MAX_TICK), requested);
  return Math.max(Math.max(Math.ceil(Math.max(0, fairUnits - dev) / 1_000), MIN_TICK), requested);
}

/** Token amount to whole lots, in 6-decimal units (rounded down). */
export function lots(tokens: number): bigint {
  const units = BigInt(Math.floor(tokens * 1e6 + 1e-6));
  return (units / LOT_UNITS) * LOT_UNITS;
}

/**
 * A taker order that stays inside the anchored band: the tick a session may pay (buy) or accept
 * (sell) for a side whose Up probability is `fairUp`, tightened by `limitTick` when given, sized to
 * `tokens` in whole lots. Null when the size rounds to nothing.
 */
export function anchoredOrder(o: { side: BookSide; dir: BookDir; fairUp: number; tokens: number; limitTick?: number; tif?: TimeInForce }): { side: number; dir: number; tick: number; size: bigint; tif: number } | null {
  const fair = o.side === "up" ? o.fairUp : 1 - o.fairUp;
  const fairUnits = Math.round(fair * 1e6);
  const requested = o.limitTick ?? (o.dir === "buy" ? MAX_TICK : MIN_TICK);
  const size = lots(o.tokens);
  if (size <= 0n) return null;
  return { side: SIDE_CODE[o.side], dir: DIR_CODE[o.dir], tick: anchoredLimit(o.dir, fairUnits, requested), size, tif: TIF_CODE[o.tif ?? "ioc"] };
}
