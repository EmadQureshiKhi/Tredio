import { anchoredBuyTick, anchoredSellTick, type FairParamsWad, fairUpUsdc, MAX_DEVIATION, notionalRoom, oiCap, PAUSE } from "@tredio/sdk/browser";

/**
 * The market maths the screens quote with, mirrored from the program (book.rs, perps.rs) with its
 * integer rounding, so a quote is what the program does. Prices on the book are ticks: thousandths
 * of a USDC per token (1 to 999); sizes are raw token units (6 decimals) in lots of 0.001.
 */

export const TICK = 1_000n;
export const LOT = 1_000n;
export const MIN_TICK = 1;
export const MAX_TICK = 999;
export const MAX_FILLS = 40;
export const ONE_USDC = 1_000_000n;
export const BPS = 10_000n;
/** Order directions and books, as the program numbers them. */
export const SIDE = { up: 0, down: 1 } as const;
export const DIR = { buy: 0, sell: 1 } as const;
/** Time in force: rests (GTC), rests only if it would not cross (post-only), or fills what it can now (IOC). */
export const TIF = { gtc: 0, postOnly: 1, ioc: 2 } as const;

export type Side = keyof typeof SIDE;
export type Dir = keyof typeof DIR;

/** USDC for `size` tokens at `tick`: size / LOT * tick (book.rs `cost`). */
export const cost = (size: bigint, tick: number) => (size / LOT) * BigInt(tick);
/** The taker fee on a fill (book.rs `fee_on`, rounding down). */
/** The taker fee on a fill, rounded up as the program charges it (book.rs). */
export const feeOn = (usdc: bigint, bps: number) => (usdc * BigInt(bps) + BPS - 1n) / BPS;
/** The least an order may lock to rest on the book (book.rs MIN_REST_USDC): 0.10 USDC. */
export const MIN_REST_USDC = 100_000n;
/** A size rounded down to whole lots. */
export const toLots = (size: bigint) => (size / LOT) * LOT;

export interface Level {
  tick: number;
  /** Raw token units resting at this price. */
  size: bigint;
  orders: number;
}

export interface Fill {
  /** Raw tokens that would fill. */
  filled: bigint;
  /** USDC paid (buy) or received before the fee (sell). */
  usdc: bigint;
  fee: bigint;
  /** The last price touched. */
  worstTick: number | null;
  /** USDC per token, from the fills. */
  average: number | null;
  /** True when the book (or the limit, or the fill cap) runs out before the whole size fills. */
  partial: boolean;
}

/** One resting order as a taker meets it. */
export interface Resting {
  tick: number;
  size: bigint;
}

/**
 * What a taker order of `size` fills against `orders` (resting orders best first: asks ascending
 * for a buy, bids descending for a sell), up to `limit` and at most `maxFills` orders, as the
 * program sweeps the book.
 */
export function sweep(orders: readonly Resting[], dir: Dir, size: bigint, limit: number, feeBps: number, maxFills = MAX_FILLS): Fill {
  let left = toLots(size);
  let usdc = 0n;
  let fee = 0n;
  let worstTick: number | null = null;
  let fills = 0;
  for (const o of orders) {
    if (left <= 0n || fills >= maxFills) break;
    if (dir === "buy" ? o.tick > limit : o.tick < limit) break;
    const take = o.size < left ? o.size : left;
    const c = cost(take, o.tick);
    usdc += c;
    fee += feeOn(c, feeBps);
    left -= take;
    worstTick = o.tick;
    fills += 1;
  }
  const filled = toLots(size) - left;
  return { filled, usdc, fee, worstTick, average: filled > 0n ? Number(usdc) / Number(filled) : null, partial: left > 0n };
}

/** How many tokens a buy of up to `budget` USDC (fees included) fills, sweeping `asks` up to `limit`. */
export function sizeForBudget(asks: readonly Resting[], budget: bigint, limit: number, feeBps: number, maxFills = MAX_FILLS): bigint {
  let left = budget;
  let size = 0n;
  let fills = 0;
  for (const o of asks) {
    if (o.tick > limit || left <= 0n || fills >= maxFills) break;
    // Per lot: the price plus its fee, rounded up so the budget is never exceeded.
    const perLot = BigInt(o.tick) + (BigInt(o.tick) * BigInt(feeBps) + BPS - 1n) / BPS;
    const lots = left / perLot;
    const take = lots * LOT < o.size ? lots * LOT : o.size;
    if (take <= 0n) break;
    size += take;
    left -= cost(take, o.tick) + feeOn(cost(take, o.tick), feeBps);
    fills += 1;
    if (take < o.size) break;
  }
  return toLots(size);
}

/** Resting orders grouped by price, best first, for the depth ladder. */
export function levelsOf(orders: readonly Resting[]): Level[] {
  const out: Level[] = [];
  for (const o of orders) {
    const last = out[out.length - 1];
    if (last && last.tick === o.tick) {
      last.size += o.size;
      last.orders += 1;
    } else out.push({ tick: o.tick, size: o.size, orders: 1 });
  }
  return out;
}

/** Best bid and ask of one side's book, and their middle. */
export function mid(bids: readonly Resting[], asks: readonly Resting[]): { bid: number | null; ask: number | null; mid: number | null } {
  const bid = bids[0]?.tick ?? null;
  const ask = asks[0]?.tick ?? null;
  return { bid, ask, mid: bid !== null && ask !== null ? (bid + ask) / 2 : (bid ?? ask) };
}

/**
 * The band a session's order on one side must stay inside: the program anchors session orders to
 * the attention-implied value of the side (fair) and lets a buy fill at most 0.10 USDC above it and
 * a sell at least 0.10 below. `index` and `opening` are raw index units; `tauSec` is time to expiry;
 * `params` the registry's fair-value parameters (`useFairParams`; today's constants until the admin sets them).
 */
export function band(side: Side, index: bigint, opening: bigint, tauSec: number, params?: FairParamsWad) {
  const up = fairUpUsdc(index, opening, BigInt(Math.max(0, Math.floor(tauSec))), params);
  const fair = side === "up" ? up : ONE_USDC - up;
  return { fair, fairTick: Number(fair / TICK), buyMax: anchoredBuyTick(fair), sellMin: anchoredSellTick(fair), deviation: MAX_DEVIATION };
}

/** The tick the program uses for a session order: a requested tick can only tighten the band (book.rs `anchored_limit`). */
export function effectiveTick(dir: Dir, requested: number, b: { buyMax: number; sellMin: number }): number {
  return dir === "buy" ? Math.min(requested, b.buyMax) : Math.max(requested, b.sellMin);
}

// --- Attention perps (perps.rs) -------------------------------------------------------------------

export const PERP = {
  maxLeverageBps: 30_000,
  tradeFeeBps: 10n,
  maintenanceBps: 1_000n,
  minMargin: ONE_USDC,
  /** A request waits this long for the next report before it may be refunded. */
  requestTtlSec: 180,
  uwad: 10n ** 18n,
  indexScale: 1_000_000n,
} as const;

/** The config's pause bit for perp opens (programs/tredio/src/state.rs `pause::PERPS`). */
export const PAUSE_PERPS = PAUSE.PERPS;

/**
 * Whether the program refuses perp opens now (the config's `paused` bits). The bit stops `request_open`
 * alone: closes, margin top-ups, liquidations and settlement go on.
 */
export const perpOpensPaused = (paused: number | undefined): boolean => ((paused ?? 0) & PAUSE_PERPS) !== 0;

/** Margin after the open fee, the fee, the notional (USDC) and the contracts (1e18 per point), at `index` (perps.rs `open_terms`). */
export function openTerms(margin: bigint, leverageBps: number, index: bigint) {
  const lev = BigInt(leverageBps);
  const net = (margin * BPS * BPS) / (BPS * BPS + lev * PERP.tradeFeeBps);
  const fee = margin - net;
  const notional = (net * lev) / BPS;
  const qty = index > 0n ? (notional * PERP.uwad) / index : 0n;
  return { net, fee, notional, qty };
}

/**
 * Position size (USDC) one side of a trend's perp may still add at `index`: its cap (the pool's cash
 * times two shared by the `live` trends, scaled by attention, at most the pool's ceiling; SDK `oiCap`)
 * less the side's exposure, converted to position size (SDK `notionalRoom`: a long near the bottom of
 * the scale could gain up to 100 points less the index a contract, so it has less room than a short).
 * The program checks the same at the fill index and refunds an open that would pass it (reason 6), so
 * this is a guide while the index moves.
 */
export function roomOnSide(pool: { cash: bigint; maxOiPerSide: bigint }, market: { longQty: bigint; shortQty: bigint } | null, isLong: boolean, index: bigint, live: number): bigint {
  const cap = oiCap(pool.cash, pool.maxOiPerSide, index, live);
  return notionalRoom(cap, isLong, market ? (isLong ? market.longQty : market.shortQty) : 0n, index);
}

/** The index at which equity meets maintenance (10% of notional), ignoring funding: a guide, not the program's check. */
export function liquidationIndex(isLong: boolean, qty: bigint, entry: bigint, margin: bigint): bigint | null {
  if (qty === 0n) return null;
  const bw = margin * PERP.uwad;
  const qe = qty * entry;
  const i = isLong ? (qe - bw) / ((qty * 9_000n) / 10_000n) : (bw + qe) / ((qty * 11_000n) / 10_000n);
  return i < 0n ? 0n : i;
}

/** An acceptable index for a request: the worst fill a trader takes, `slippagePct` beyond the current index. */
export function acceptableIndex(isLong: boolean, opening: boolean, index: bigint, slippagePct: number): bigint {
  const bps = BigInt(Math.round(slippagePct * 100));
  // Opening a long or closing a short buys: it accepts a higher index; the others a lower one.
  const buys = isLong === opening;
  if (buys) return (index * (BPS + bps)) / BPS;
  const low = (index * (BPS - bps)) / BPS;
  return low < 0n ? 0n : low;
}

/** Parses a decimal amount ("12.5") into raw units with `decimals`; null when it is not a number. */
export function parseAmount(text: string, decimals = 6): bigint | null {
  const t = text.trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [whole = "0", frac = ""] = t.split(".");
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}
