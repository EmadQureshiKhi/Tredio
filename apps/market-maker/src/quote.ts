// Quoting math for the Tredio book, pure so it is tested without a chain. Prices are USDC per token
// in ticks of 0.001 (1 to 999); sizes are raw token units (6 decimals) in lots of 0.001 token.

export const TICKS = 1000;
export const MIN_TICK = 1;
export const MAX_TICK = 999;
export const LOT = 1000n;
export const TOKEN = 1_000_000;
/** The index cap, in points: a series that opened there can only settle Down. */
export const INDEX_CAP_POINTS = 100;

export interface Level {
  tick: number;
  /** Raw token units, a multiple of LOT. */
  size: bigint;
}

export interface Ladder {
  /** Best first: bids by descending tick, asks by ascending tick. */
  bids: Level[];
  asks: Level[];
}

export const EMPTY: Ladder = { bids: [], asks: [] };

export interface QuoteParams {
  /** Distance from fair value to the first bid and ask, as a price (0.02 is 2 cents). */
  halfSpread: number;
  /** Extra distance per further level. */
  levelStep: number;
  levels: number;
  /** Tokens per level. */
  levelTokens: number;
  /** Largest shift of the quotes against net inventory, as a price. */
  maxSkew: number;
  /** Net Up minus Down tokens at which the skew is largest and the side adding to it stops bidding. */
  inventoryLimit: number;
  /** Extra half-spread at expiry, growing linearly over the last `expiryWidenSec` (or the last third of the window). */
  expiryWiden: number;
  expiryWidenSec: number;
  /** Extra half-spread within `reportWidenSec` after an index report and before the next one is due. */
  reportWiden: number;
  reportWidenSec: number;
  /** How often reports are expected, seconds. */
  reportIntervalSec: number;
}

export interface Moment {
  /** Seconds to expiry. */
  tau: number;
  /** The series' window, seconds. */
  window: number;
  /** Seconds since the trend's last index report. */
  reportAge: number;
}

export interface Holdings {
  /** Tokens the house owns per side: free in its position, resting in asks, or waiting in its seat. */
  up: number;
  down: number;
  /** USDC available to back bids in this series. */
  usdc: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const bidTick = (p: number) => Math.floor(p * TICKS + 1e-9);
const askTick = (p: number) => Math.ceil(p * TICKS - 1e-9);
/** Tokens to raw units, rounded down to whole lots. */
export const lots = (tokens: number) => (BigInt(Math.floor(Math.max(0, tokens) * TOKEN)) / LOT) * LOT;
/** The USDC a bid of `size` at `tick` locks (the program's `cost`). */
export const bidCost = (size: bigint, tick: number) => (size / LOT) * BigInt(tick);

/** The half-spread for a series now: wider as expiry nears and around index reports. */
export function halfSpreadAt(q: QuoteParams, m: Moment): number {
  const span = Math.min(q.expiryWidenSec, m.window / 3);
  const toExpiry = span > 0 ? clamp(1 - m.tau / span, 0, 1) : 0;
  const justReported = m.reportAge < q.reportWidenSec;
  const reportDue = m.reportAge > q.reportIntervalSec - q.reportWidenSec;
  return q.halfSpread + q.expiryWiden * toExpiry + (justReported || reportDue ? q.reportWiden : 0);
}

/**
 * Bid and ask ladders for Up around `fairUp` and for Down around 1 - fairUp, skewed against net
 * inventory. Each side's center moves by the same skew in opposite directions, and ticks round
 * away from the center, so the two sides' asks always sum to more than 1 USDC and their bids to
 * less: the quotes never offer a complete set below or buy one above its redemption value.
 */
export function ladders(fairUp: number, half: number, h: Holdings, q: QuoteParams): { up: Ladder; down: Ladder } {
  const net = h.up - h.down;
  const pressure = clamp(net / q.inventoryLimit, -1, 1);
  const skew = -q.maxSkew * pressure;
  let usdcLeft = h.usdc;
  const side = (center: number, held: number, bidding: boolean): Ladder => {
    const bids: Level[] = [];
    const asks: Level[] = [];
    let tokensLeft = held;
    for (let i = 0; i < q.levels; i++) {
      const off = half + i * q.levelStep;
      const bid = bidTick(center - off);
      const ask = askTick(center + off);
      const size = lots(q.levelTokens);
      if (bidding && bid >= MIN_TICK && size > 0n) {
        const cost = Number(bidCost(size, bid)) / TOKEN;
        if (cost <= usdcLeft) {
          bids.push({ tick: bid, size });
          usdcLeft -= cost;
        }
      }
      const askSize = lots(Math.min(q.levelTokens, tokensLeft));
      if (ask <= MAX_TICK && askSize > 0n) {
        asks.push({ tick: ask, size: askSize });
        tokensLeft -= Number(askSize) / TOKEN;
      }
    }
    return { bids, asks };
  };
  // Long Up: stop buying more Up. Long Down: stop buying more Down.
  const up = side(fairUp + skew, h.up, net < q.inventoryLimit);
  const down = side(1 - fairUp - skew, h.down, -net < q.inventoryLimit);
  return { up, down };
}

/**
 * Whether resting orders need replacing: a level appeared or vanished, one is less than half its
 * wanted size (someone traded), or a price is off by `thresholdTicks` or more (fair value moved).
 */
export function needsRequote(live: Ladder, want: Ladder, thresholdTicks: number): boolean {
  for (const [a, b] of [
    [live.bids, want.bids],
    [live.asks, want.asks],
  ] as const) {
    if (a.length !== b.length) return true;
    for (const [i, l] of a.entries()) {
      const w = b[i]!;
      if (Math.abs(l.tick - w.tick) >= thresholdTicks || l.size * 2n < w.size) return true;
    }
  }
  return false;
}

export interface Candidate {
  id: bigint;
  window: number;
  tau: number;
  /** Opening index, points. */
  opening: number;
  /** Seconds since the trend's last report, and whether the trend is Active. */
  reportAge: number;
  active: boolean;
  /**
   * Whether the last report was clamped (the registry's raw value differs from its index): the next
   * reports move toward the raw value, so their direction is public and quotes around the index would
   * be picked off.
   */
  catchingUp?: boolean;
}

export interface PickRules {
  maxSeries: number;
  stopBeforeExpirySec: number;
  stalenessLimit: number;
}

/**
 * The series worth quoting: trading for longer than `stopBeforeExpirySec`, on an Active trend whose
 * index is fresh and not catching up a clamped move, and not opened at the index cap (its Up is worth
 * nothing and its Down a full USDC, so quoting either around the model would give money away).
 * Shorter windows first, then the soonest to expire.
 */
export function pickSeries<T extends Candidate>(series: readonly T[], r: PickRules): T[] {
  return series
    .filter((s) => s.active && !s.catchingUp && s.tau > r.stopBeforeExpirySec && s.reportAge <= r.stalenessLimit && s.opening < INDEX_CAP_POINTS)
    .sort((a, b) => a.window - b.window || a.tau - b.tau)
    .slice(0, r.maxSeries);
}

/** Complete sets to mint so each side holds at least `target` tokens, limited by spare USDC; 0 below one token. */
export function setsToMint(h: { up: number; down: number }, target: number, spareUsdc: number): bigint {
  const need = target - Math.min(h.up, h.down);
  if (need < target / 2) return 0n;
  const amount = lots(Math.min(need, spareUsdc));
  return amount >= BigInt(TOKEN) ? amount : 0n;
}

/**
 * Drops levels that would cross someone else's best order: the book skips a post-only order that
 * would trade, so keeping it in the wanted ladder would re-quote every cycle for nothing.
 */
export function withoutCrossing(want: Ladder, otherBestBid: number | null, otherBestAsk: number | null): Ladder {
  return {
    bids: otherBestAsk === null ? want.bids : want.bids.filter((l) => l.tick < otherBestAsk),
    asks: otherBestBid === null ? want.asks : want.asks.filter((l) => l.tick > otherBestBid),
  };
}
