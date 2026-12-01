import { z } from "zod";
import { MAX_LEVERAGE } from "./perps";
import { type Side, trendIdentifier } from "./rules";

/**
 * Copy-trading on attention perps. A leader's open perp positions are added up per trend into one
 * holding; each change between two snapshots (open, increase, decrease, close, flip) becomes an
 * order for every follower, sized by the follower's own settings and capped by them. Diffing
 * holdings mirrors manual trades and Autopilot trades alike, and a missed snapshot never
 * double-counts: the next diff starts from what the follower holds.
 *
 * Tredio's perps are isolated positions that open and close whole, so an increase is a new copy,
 * a close closes every copy in that trend, and a decrease closes whole copies, newest first, only
 * as far as the leader went (`positionsToClose`).
 *
 * A leader can see when followers trade, so a copied opening's acceptable index is held to the
 * follower's slippage from the index now and from the leader's own fill, and the copy is skipped once
 * the index has moved further. Open losses count against the daily loss limit, and a follow whose
 * open copies lose its loss cap is closed out and paused.
 */

export interface Holding {
  side: Side;
  /** Size in contracts (USDC per index point). */
  size: number;
  /** Net margin posted, USDC. */
  marginUsdc: number;
  /** Average entry index (points), when known. */
  entryPrice?: number | null;
}

/** `price` on openings is the leader's own fill index, when the snapshots show it. `market` is the trend's identifier. */
export type Change =
  | { kind: "open"; market: string; side: Side; size: number; leverage: number; price?: number }
  | { kind: "increase"; market: string; side: Side; size: number; leverage: number; price?: number }
  | { kind: "decrease"; market: string; side: Side; fraction: number }
  | { kind: "close"; market: string; side: Side };

/** Leverage implied by a holding at `price`. */
const leverageOf = (h: Holding, price: number) => (h.marginUsdc > 0 && price > 0 ? (h.size * price) / h.marginUsdc : 1);
const positive = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
/** The index the size added between two holdings filled at, from their average entries. */
function addedAt(before: Holding, after: Holding): number | undefined {
  if (!positive(before.entryPrice) || !positive(after.entryPrice)) return undefined;
  const fill = (after.entryPrice * after.size - before.entryPrice * before.size) / (after.size - before.size);
  return positive(fill) ? fill : undefined;
}
const withPrice = <T extends object>(c: T, price: number | null | undefined): T & { price?: number } => (positive(price) ? { ...c, price } : c);

/** What changed in one trend between two snapshots of a leader. */
export function diffHolding(market: string, before: Holding | null, after: Holding | null, price: number): Change[] {
  const eps = 1e-12;
  if (!before && !after) return [];
  if (!before && after) return [withPrice({ kind: "open" as const, market, side: after.side, size: after.size, leverage: leverageOf(after, price) }, after.entryPrice)];
  if (before && !after) return [{ kind: "close", market, side: before.side }];
  const b = before!;
  const a = after!;
  if (a.side !== b.side) {
    return [{ kind: "close", market, side: b.side }, withPrice({ kind: "open" as const, market, side: a.side, size: a.size, leverage: leverageOf(a, price) }, a.entryPrice)];
  }
  if (a.size > b.size + eps) return [withPrice({ kind: "increase" as const, market, side: a.side, size: a.size - b.size, leverage: leverageOf(a, price) }, addedAt(b, a))];
  if (a.size < b.size - eps) return [{ kind: "decrease", market, side: a.side, fraction: 1 - a.size / b.size }];
  return [];
}

/**
 * A leader's open positions added up per trend. A trend where the leader holds both sides is netted
 * to the larger side, with margin and entry from that side's positions.
 */
export function holdingsOf(positions: ReadonlyArray<{ market: string; side: Side; size: number; marginUsdc: number; entryPrice: number | null }>): Map<string, Holding> {
  const sides = new Map<string, Record<Side, { size: number; margin: number; cost: number; priced: number }>>();
  for (const p of positions) {
    if (!(p.size > 0)) continue;
    const s = sides.get(p.market) ?? { long: { size: 0, margin: 0, cost: 0, priced: 0 }, short: { size: 0, margin: 0, cost: 0, priced: 0 } };
    const x = s[p.side];
    x.size += p.size;
    x.margin += p.marginUsdc;
    if (positive(p.entryPrice)) {
      x.cost += p.entryPrice * p.size;
      x.priced += p.size;
    }
    sides.set(p.market, s);
  }
  const out = new Map<string, Holding>();
  for (const [market, s] of sides) {
    const side: Side = s.long.size >= s.short.size ? "long" : "short";
    const x = s[side];
    const other = s[side === "long" ? "short" : "long"];
    const size = x.size - other.size;
    if (size <= 1e-12) continue;
    out.set(market, { side, size, marginUsdc: (x.margin * size) / x.size, entryPrice: x.priced > 0 ? x.cost / x.priced : null });
  }
  return out;
}

/** Slippage a copied opening may take when a follow does not say, percent of the index. */
export const DEFAULT_COPY_SLIPPAGE_PCT = 2;
/**
 * The most a copy may take. A copy fills at the next oracle report, not at the index it saw, and
 * reports move the index by a few percent; past this a copy would mostly chase the leader.
 */
export const MAX_COPY_SLIPPAGE_PCT = 5;

/**
 * A follower's settings, as the API accepts them. The account's owner approves them exactly as
 * sent, and what is stored follows from them (defaults filled in).
 */
export const followSettingsSchema = z
  .object({
    /** ratio: the leader's size times `ratio`; fixed: `fixedMarginUsdc` per opening trade. */
    mode: z.enum(["ratio", "fixed"]),
    ratio: z.number().positive().max(10).default(1),
    fixedMarginUsdc: z.number().nonnegative().max(1_000_000).default(0),
    /** Largest margin per trend, USDC. */
    maxMarginUsdc: z.number().positive().max(1_000_000),
    /** Highest leverage to copy; higher leader leverage is reduced to this. */
    maxLeverage: z.number().min(1).max(MAX_LEVERAGE).default(MAX_LEVERAGE),
    /** Stop opening copies for the rest of the UTC day once realized and open losses reach this. */
    maxDailyLossUsdc: z.number().positive().max(1_000_000),
    /** Worst fill for a copied opening, percent from the index now and from the leader's fill (the tighter wins). */
    maxSlippagePct: z.number().min(0.05).max(MAX_COPY_SLIPPAGE_PCT).default(DEFAULT_COPY_SLIPPAGE_PCT),
    /** Close every open copy and pause the follow once they are down this much together, USDC. Defaults to the daily loss limit. */
    maxOpenLossUsdc: z.number().positive().max(1_000_000).optional(),
  })
  .refine((s) => s.mode !== "fixed" || s.fixedMarginUsdc > 0, { message: "fixed mode needs a margin per trade", path: ["fixedMarginUsdc"] })
  .transform((s) => ({ ...s, maxOpenLossUsdc: s.maxOpenLossUsdc ?? s.maxDailyLossUsdc }));

export type FollowSettings = z.output<typeof followSettingsSchema>;
export type FollowSettingsInput = z.input<typeof followSettingsSchema>;

/** Settings as a row holds them, with the defaults of any field it leaves out. */
export function withFollowDefaults(s: Omit<FollowSettings, "maxSlippagePct" | "maxOpenLossUsdc"> & Partial<FollowSettings>): FollowSettings {
  return { ...s, maxSlippagePct: s.maxSlippagePct ?? DEFAULT_COPY_SLIPPAGE_PCT, maxOpenLossUsdc: s.maxOpenLossUsdc ?? s.maxDailyLossUsdc };
}

/** PnL of open positions at each trend's index, USDC, fees and funding aside; one with no index or entry yet counts as flat. */
export function openPnl(positions: ReadonlyArray<{ market: string; side: Side; size: number; entryPrice: number | null }>, marks: ReadonlyMap<string, number>): number {
  let pnl = 0;
  for (const p of positions) {
    const mark = marks.get(p.market);
    if (!positive(mark) || !positive(p.entryPrice)) continue;
    pnl += (p.side === "long" ? mark - p.entryPrice : p.entryPrice - mark) * p.size;
  }
  return pnl;
}

/** True once a follow's open copies are down its loss cap. */
export const lossCapReached = (f: FollowSettings, openPnlUsdc: number) => openPnlUsdc <= -f.maxOpenLossUsdc;

/**
 * The worst index a copied opening may fill at: `slippagePct` from the index now and from the
 * leader's fill, whichever is tighter, and never more than MAX_COPY_SLIPPAGE_PCT. A leader cannot
 * widen it by filling at an off-market index. Once the index is already past the limit from the
 * leader's fill, the copy would only chase them: it is skipped with the reason. Without a fill
 * (none known) the index alone bounds it.
 */
export function copyLimit(side: Side, mark: number, leaderFill: number | undefined, requestedPct: number): { worstPrice: number } | { skip: string } {
  const slippagePct = Math.min(requestedPct, MAX_COPY_SLIPPAGE_PCT);
  const s = slippagePct / 100;
  const dir = side === "long" ? 1 : -1;
  const fromMark = mark * (1 + dir * s);
  if (!positive(leaderFill)) return { worstPrice: fromMark };
  const fromLeader = leaderFill * (1 + dir * s);
  if (dir * (mark - fromLeader) > 0) {
    const moved = (dir * (mark - leaderFill) * 100) / leaderFill;
    return { skip: `the index moved ${moved.toFixed(2)}% from the leader's fill, past your ${slippagePct}% limit` };
  }
  return { worstPrice: dir > 0 ? Math.min(fromMark, fromLeader) : Math.max(fromMark, fromLeader) };
}

export type MirrorOrder =
  | { action: "open"; market: string; side: Side; size: number; leverage: number; marginUsdc: number; worstPrice: number }
  | { action: "reduce"; market: string; side: Side; size: number }
  | { action: "skip"; market: string; reason: string };

/** Where a follow stands when a change is copied. */
export interface MirrorContext {
  /** The trend's index now, in points. */
  price: number;
  /** Realized PnL of the follow's copies today (UTC), USDC. */
  realizedTodayUsdc: number;
  /** PnL of the follow's open copies at the index, USDC. */
  openPnlUsdc: number;
  /** The most leverage the follower can open at (the program's 3x). Copies above it are reduced to it. */
  maxLeverage: number;
}

/**
 * The follower's order for one leader change, given what the follower holds in that trend now.
 * Reductions and closes always copy, so a follower is never left holding the leader's exit;
 * openings copy within the follow's caps.
 */
export function mirror(change: Change, f: FollowSettings, held: Holding | null, at: MirrorContext): MirrorOrder {
  const market = change.market;
  if (change.kind === "close" || change.kind === "decrease") {
    if (!held || held.side !== change.side) return { action: "skip", market, reason: "the follower holds no matching position" };
    const fraction = change.kind === "close" ? 1 : change.fraction;
    return { action: "reduce", market, side: held.side, size: held.size * fraction };
  }
  if (!trendIdentifier.safeParse(market).success) return { action: "skip", market, reason: `${market} is not a trend identifier` };
  if (at.realizedTodayUsdc + at.openPnlUsdc <= -f.maxDailyLossUsdc) return { action: "skip", market, reason: "daily loss limit reached" };
  if (lossCapReached(f, at.openPnlUsdc)) return { action: "skip", market, reason: "open copies are at the loss cap" };
  if (held && held.side !== change.side) return { action: "skip", market, reason: "the follower holds the opposite side" };
  const price = at.price;
  if (!(price > 0)) return { action: "skip", market, reason: "no index" };
  const limit = copyLimit(change.side, price, change.price, f.maxSlippagePct);
  if ("skip" in limit) return { action: "skip", market, reason: limit.skip };
  const leverage = Math.max(1, Math.min(change.leverage, f.maxLeverage, at.maxLeverage));
  let margin = f.mode === "ratio" ? (change.size * f.ratio * price) / leverage : change.kind === "open" ? f.fixedMarginUsdc : 0;
  const room = f.maxMarginUsdc - (held?.marginUsdc ?? 0);
  margin = Math.min(margin, room);
  if (margin <= 0) return { action: "skip", market, reason: change.kind === "increase" && f.mode === "fixed" ? "fixed size copies openings only" : "position cap reached" };
  return { action: "open", market, side: change.side, size: (margin * leverage) / price, leverage, marginUsdc: margin, worstPrice: limit.worstPrice };
}
