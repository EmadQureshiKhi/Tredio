// What a persona does next and how much, and when the next turn comes: pure, so it is tested
// without a chain. Amounts are USDC (or tokens) as numbers; the trader turns them into raw units.
import { PAUSE } from "@tredio/sdk";

export type Rng = () => number;
export type Side = "up" | "down";

/**
 * How a persona trades:
 * - momentum: sides with the index's move since the series opened;
 * - contrarian: fades it;
 * - perps: mostly attention perps, both ways;
 * - coins: mostly trend coins;
 * - swing: a bit of everything, holds longer.
 */
export type Style = "momentum" | "contrarian" | "perps" | "coins" | "swing";
export const STYLES: readonly Style[] = ["momentum", "contrarian", "perps", "coins", "swing"];

/** The anchor: a session order may not fill more than 0.10 USDC from the attention-implied value. */
export const MAX_DEVIATION = 0.1;
export const TICKS = 1000;

export interface Book {
  /** Best ask and bid ticks (1 to 999) and their sizes in tokens, null when the book is empty. */
  bestAsk: { tick: number; tokens: number } | null;
  bestBid: { tick: number; tokens: number } | null;
}

export interface SeriesView {
  id: bigint;
  /** Fair value of Up now, 0 to 1. */
  fairUp: number;
  /** Index move since the series opened, in points. */
  move: number;
  up: Book;
  down: Book;
}

/** A live trend as the persona sees it. */
export interface TrendView {
  number: number;
  slot: number;
  /** Points, 0 to 100. */
  index: number;
  /** Active with a fresh index: new risk is allowed. */
  tradable: boolean;
  /** The newest series with a market that is not about to expire, if any. */
  series: SeriesView | null;
  /** A coin curve that takes trades. */
  coin: boolean;
}

export interface Holding {
  series: bigint;
  /** Whether the series still trades; `settled` once it has an outcome. */
  trading: boolean;
  settled: boolean;
  up: number;
  down: number;
}

export interface CoinHolding {
  trend: number;
  coins: number;
  /** USDC per coin now (the curve's or pool's spot), or null when its curve was not read. */
  price: number | null;
}

/**
 * Coins a session may sell under the cap left: the program counts what a session's coin sale brings in
 * against its daily cap, as it counts what a buy spends (coins.rs `sell_coin`). At the spot price, which is
 * above what a sale brings in after fees and the curve's slope; none when the price is not known.
 */
export function coinsSellable(c: CoinHolding, capLeft: number): number {
  if (c.price === null || c.price <= 0) return 0;
  const coins = floor3(Math.min(c.coins, capLeft / c.price));
  // A sale worth under a cent brings in nothing after the curve's fee (the program refuses it: ZeroAmount).
  return coins * c.price >= MIN_COIN_SALE_USDC ? coins : 0;
}

/** The least a demo trader sells coins for: smaller sales round to nothing. */
export const MIN_COIN_SALE_USDC = 0.01;

export interface PerpView {
  seq: bigint;
  trend: number;
  /** 0 pending open, 1 open, 2 pending close. */
  state: number;
  isLong: boolean;
  openedAt: number;
}

/** What a persona has and sees when it is its turn. */
export interface State {
  nowSec: number;
  /** USDC in the trading account. */
  usdc: number;
  /** USDC the persona may still move out today, under its local cap. */
  capLeft: number;
  trends: TrendView[];
  holdings: Holding[];
  coins: CoinHolding[];
  perps: PerpView[];
  /** The program's paused areas (`PAUSE` bits): an action they stop is not chosen. */
  paused: number;
}

export interface Sizing {
  minTradeUsdc: number;
  maxTradeUsdc: number;
  /** Draw from the faucet when the account holds less than this. */
  faucetBelow: number;
}

export type Action =
  | { kind: "faucet" }
  | { kind: "redeem"; series: bigint; up: number; down: number }
  | { kind: "mint"; trend: TrendView; series: bigint; amount: number }
  | { kind: "buy"; trend: TrendView; series: bigint; side: Side; tick: number; tokens: number }
  | { kind: "sell"; series: bigint; side: Side; tick: number; tokens: number }
  | { kind: "perpOpen"; trend: TrendView; isLong: boolean; margin: number; leverageBps: number; acceptableIndex: number }
  | { kind: "perpClose"; perp: PerpView; acceptableIndex: number }
  | { kind: "coinBuy"; trend: TrendView; usdc: number }
  | { kind: "coinSell"; trend: number; coins: number };

export type Kind = Action["kind"];

const MAX_PERPS = 3;
/** A perp is held at least this long before its persona may close it. */
export const MIN_PERP_HOLD_SEC = 600;

const WEIGHTS: Record<Style, Record<"mint" | "buy" | "sell" | "perpOpen" | "perpClose" | "coinBuy" | "coinSell", number>> = {
  momentum: { mint: 1, buy: 4, sell: 1.5, perpOpen: 1.5, perpClose: 1, coinBuy: 1, coinSell: 0.5 },
  contrarian: { mint: 1, buy: 3, sell: 2, perpOpen: 1.5, perpClose: 1, coinBuy: 0.5, coinSell: 0.7 },
  perps: { mint: 0.5, buy: 1, sell: 0.5, perpOpen: 4, perpClose: 3, coinBuy: 0.5, coinSell: 0.3 },
  coins: { mint: 0.5, buy: 1, sell: 0.5, perpOpen: 0.5, perpClose: 0.5, coinBuy: 4, coinSell: 2 },
  swing: { mint: 2, buy: 2, sell: 1, perpOpen: 1.5, perpClose: 0.7, coinBuy: 1, coinSell: 0.5 },
};

/** Whether it is between 08:00 and midnight where the persona lives. */
export function isAwake(utcOffset: number, nowSec: number): boolean {
  const hour = (((nowSec / 3600 + utcOffset) % 24) + 24) % 24;
  return hour >= 8;
}

/** Seconds until the next turn: exponential around `86400 / actionsPerDay`, never under `minGapSec`. */
export function nextDelaySec(actionsPerDay: number, rng: Rng, minGapSec = 5): number {
  const mean = 86_400 / Math.max(1, actionsPerDay);
  return Math.max(minGapSec, -Math.log(1 - rng()) * mean);
}

/** The end of the active period: a date means the end of that UTC day; a full timestamp is used as it is. */
export function untilSec(until: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(until) ? Date.parse(`${until}T23:59:59Z`) : Date.parse(until);
  if (Number.isNaN(ms)) throw new Error(`not a date: ${until}`);
  return Math.floor(ms / 1000);
}

/** One pick from weighted options; null when every weight is zero. */
export function weighted<T>(options: readonly (readonly [T, number])[], rng: Rng): T | null {
  const total = options.reduce((s, [, w]) => s + Math.max(0, w), 0);
  if (total <= 0) return null;
  let r = rng() * total;
  for (const [v, w] of options) {
    r -= Math.max(0, w);
    if (r < 0) return v;
  }
  return options[options.length - 1]![0];
}

const between = (rng: Rng, lo: number, hi: number) => lo + rng() * (hi - lo);
const floor3 = (x: number) => Math.floor(x * 1000) / 1000;

/** A trade size in USDC: random within the persona's range, never above what it holds or may still spend. */
export function tradeSize(s: Pick<State, "usdc" | "capLeft">, z: Sizing, rng: Rng): number {
  const want = between(rng, z.minTradeUsdc, z.maxTradeUsdc);
  const size = Math.floor(Math.min(want, s.usdc, s.capLeft) * 2) / 2;
  return size >= z.minTradeUsdc ? size : 0;
}

/** The side a persona takes: its style read against the index's move since the series opened, with some noise. */
export function sideFor(style: Style, move: number, rng: Rng): Side {
  const rising: Side = move >= 0 ? "up" : "down";
  const falling: Side = rising === "up" ? "down" : "up";
  const follow = style === "momentum" ? 0.8 : style === "contrarian" ? 0.25 : 0.55;
  return rng() < follow ? rising : falling;
}

/** The worst tick an anchored order may fill at (the program's `anchored_limit`). */
export function anchorTick(buy: boolean, fair: number): number {
  return buy ? Math.min(999, Math.floor((fair + MAX_DEVIATION) * TICKS + 1e-9)) : Math.max(1, Math.ceil((fair - MAX_DEVIATION) * TICKS - 1e-9));
}

/** A buy the anchor allows: the side's best ask if it is within the band, sized to `usdc`. */
export function takeable(series: SeriesView, side: Side, buy: boolean, usdc: number): { tick: number; tokens: number } | null {
  const fair = side === "up" ? series.fairUp : 1 - series.fairUp;
  const book = side === "up" ? series.up : series.down;
  const best = buy ? book.bestAsk : book.bestBid;
  if (!best) return null;
  const limit = anchorTick(buy, fair);
  if (buy ? best.tick > limit : best.tick < limit) return null;
  const tokens = floor3(buy ? Math.min(best.tokens, usdc / (best.tick / TICKS)) : Math.min(best.tokens, usdc));
  return tokens >= 0.001 ? { tick: best.tick, tokens } : null;
}

/** Hotter trends draw more attention, but every one gets some. */
export function pickTrend(trends: readonly TrendView[], rng: Rng): TrendView | null {
  return weighted(trends.map((t) => [t, 10 + t.index] as const), rng);
}

/** The persona's next action, or null when nothing it may do fits. */
export function nextAction(style: Style, s: State, z: Sizing, rng: Rng): Action | null {
  if (s.usdc < z.faucetBelow) return { kind: "faucet" };
  const settled = s.holdings.find((h) => h.settled && (h.up > 0 || h.down > 0));
  if (settled) return { kind: "redeem", series: settled.series, up: settled.up, down: settled.down };

  const w = WEIGHTS[style];
  const tradable = s.trends.filter((t) => t.tradable);
  const withSeries = tradable.filter((t) => t.series !== null);
  const withCoins = tradable.filter((t) => t.coin);
  const sellable = s.holdings.filter((h) => h.trading && (h.up > 0 || h.down > 0));
  const closable = s.perps.filter((p) => p.state === 1 && s.nowSec - p.openedAt >= MIN_PERP_HOLD_SEC);
  const pending = s.perps.filter((p) => p.state !== 1).length;
  const coinsHeld = s.coins.filter((c) => c.coins > 0 && coinsSellable(c, s.capLeft) > 0);
  const spend = s.capLeft >= z.minTradeUsdc && s.usdc >= z.minTradeUsdc;
  // What a pause stops (the program answers Paused): sets and coin buys with series, orders with the book, perp opens with perps.
  const open = (area: number) => (s.paused & area) === 0;
  const kind = weighted(
    [
      ["mint", spend && withSeries.length && open(PAUSE.SERIES) ? w.mint : 0],
      ["buy", spend && withSeries.length && open(PAUSE.BOOK) ? w.buy : 0],
      ["sell", sellable.length && open(PAUSE.BOOK) ? w.sell : 0],
      ["perpOpen", spend && tradable.length && s.perps.length < MAX_PERPS && pending === 0 && open(PAUSE.PERPS) ? w.perpOpen : 0],
      ["perpClose", closable.length ? w.perpClose : 0],
      ["coinBuy", spend && withCoins.length && open(PAUSE.SERIES) ? w.coinBuy : 0],
      ["coinSell", coinsHeld.length ? w.coinSell : 0],
    ] as const,
    rng,
  );
  switch (kind) {
    case "mint": {
      const t = pickTrend(withSeries, rng)!;
      const amount = tradeSize(s, z, rng);
      return amount > 0 ? { kind: "mint", trend: t, series: t.series!.id, amount } : null;
    }
    case "buy": {
      const t = pickTrend(withSeries, rng)!;
      const usdc = tradeSize(s, z, rng);
      // Nobody offers the side it wants inside the anchor: take the other one if it is, as a trader at the screen would.
      const want = sideFor(style, t.series!.move, rng);
      for (const side of [want, want === "up" ? "down" : "up"] as const) {
        const take = usdc > 0 ? takeable(t.series!, side, true, usdc) : null;
        if (take) return { kind: "buy", trend: t, series: t.series!.id, side, ...take };
      }
      return null;
    }
    case "sell": {
      const h = sellable[Math.floor(rng() * sellable.length)]!;
      const side: Side = h.up >= h.down ? "up" : "down";
      const view = s.trends.find((t) => t.series?.id === h.series)?.series;
      if (!view) return null;
      // Half to all of the position.
      const take = takeable(view, side, false, (side === "up" ? h.up : h.down) * between(rng, 0.5, 1));
      return take ? { kind: "sell", series: h.series, side, ...take } : null;
    }
    case "perpOpen": {
      const t = pickTrend(tradable, rng)!;
      const isLong = sideFor(style, t.series?.move ?? 0, rng) === "up";
      const leverageBps = weighted([[10_000, 3], [15_000, 3], [20_000, 2], [30_000, 1]] as const, rng)!;
      const margin = Math.max(tradeSize(s, z, rng), 0);
      if (margin < 1) return null;
      // Up to 3% worse than the index now, within the index's bounds.
      const acceptableIndex = isLong ? Math.min(100, t.index * 1.03) : Math.max(0, t.index * 0.97);
      return { kind: "perpOpen", trend: t, isLong, margin, leverageBps, acceptableIndex };
    }
    case "perpClose": {
      const p = closable.reduce((a, b) => (b.openedAt < a.openedAt ? b : a));
      return { kind: "perpClose", perp: p, acceptableIndex: p.isLong ? 0 : 100 };
    }
    case "coinBuy": {
      const t = pickTrend(withCoins, rng)!;
      const usdc = tradeSize(s, z, rng);
      return usdc > 0 ? { kind: "coinBuy", trend: t, usdc } : null;
    }
    case "coinSell": {
      const c = coinsHeld[Math.floor(rng() * coinsHeld.length)]!;
      const coins = floor3(Math.min(c.coins * between(rng, 0.3, 1), coinsSellable(c, s.capLeft)));
      return coins > 0 && coins * (c.price ?? 0) >= MIN_COIN_SALE_USDC ? { kind: "coinSell", trend: c.trend, coins } : null;
    }
    default:
      return null;
  }
}
