// Trend coins read from their curve accounts (programs/tredio/src/instructions/coins.rs).
import type { Curve } from "./generated/tredio";

/** One billion virtual coins (6 decimals) back every curve (coins.rs `VIRTUAL_TOKENS`). */
export const VIRTUAL_TOKENS = 1_000_000_000n * 1_000_000n;
/** Curve stages (coins.rs): open on the curve, full and ready to graduate, graduated into its pool. */
export const COIN_STAGE = { OPEN: 0, READY: 1, GRADUATED: 2 } as const;

/** USDC per coin: the curve's spot (its quote over its tokens), or the pool's after graduation (both 6 decimals). */
export function coinSpot(c: Pick<Curve, "stage" | "poolQuote" | "poolCoins" | "math">): number {
  if (c.stage === COIN_STAGE.GRADUATED && c.poolCoins > 0n) return Number(c.poolQuote) / Number(c.poolCoins);
  const tokens = VIRTUAL_TOKENS - c.math.sold;
  return tokens > 0n ? Number(c.math.virtualQuote + c.math.reserve) / Number(tokens) : 0;
}
