// What the keeper sends, decided from one snapshot in priority order: protect solvency first
// (liquidations, filling pending perp requests, retired settlements), then pay out (series
// settlement, graduation), then lifecycle, then new series and markets, then funding marks and
// cleanup of expired markets. Pure, so it is tested without a chain.
import { equity, fairUpUsdc, liquidatable, liveSettlements, SETTLED_LEN, settlementOf } from "@tredio/sdk";
import type { Snapshot } from "./snapshot";

export type ActionKind =
  | "liquidate"
  | "executePerp"
  | "settleRetired"
  | "settleSeries"
  | "graduate"
  | "retire"
  | "openSeries"
  | "initMarket"
  | "createCurve"
  | "pokePerp"
  | "cancelExpired"
  | "sweepFees"
  | "collect"
  | "closeMarket"
  | "closePosition"
  | "pruneOrder"
  | "registerPosition"
  | "reconcilePerps";

/** One transaction the keeper wants to send; `key` keeps the same work from going out twice. */
export interface Action {
  key: string;
  kind: ActionKind;
  reason: string;
  /** What the action needs to build its instruction. */
  args: Record<string, unknown>;
}

/** Position closes per scan, so cleanup never crowds out the rest of the work. */
export const MAX_POSITION_CLOSES = 10;
/** Orders pruned in one pass, at most. */
export const MAX_PRUNES = 12;
/** The program's rest band (`REST_BAND` in book.rs): how far from the implied value an order may rest (0.25 USDC). */
export const REST_BAND = 250_000n;
const TICK = 1_000n;
const ONE_USDC = 1_000_000n;

export interface PlanConfig {
  /** Series windows the keeper opens (seconds). */
  windows: readonly number[];
  coins: boolean;
  /** Seconds after expiry before settling, so the settling observation has landed. */
  settleDelaySec: number;
}

export const MAX_RETIRED_SETTLEMENTS = 4;
export const VOID_GRACE = 2 * 86_400;
/** The index cap: at 100 points Up could never win, so no series opens there. */
export const INDEX_CAP_UNITS = 100_000_000;
const NONE = "11111111111111111111111111111111";

export function plan(s: Snapshot, cfg: PlanConfig): Action[] {
  const out: Action[] = [];
  const now = s.now;
  const reg = s.registry;
  const slotOf = (number: number) => reg.trends.find((t) => t.number === number);
  const rawSlot = (slot: number) => reg.raw.slots[slot];
  const fresh = (t: { updated_at: number }) => now - t.updated_at <= reg.params.stalenessLimit;
  const marketOf = (n: number) => s.perpMarkets.find((m) => m.data.trendNumber === n)?.data;

  // Liquidations at the latest fresh index.
  for (const p of s.positions) {
    if (p.data.state !== 1 && p.data.state !== 2) continue;
    const t = slotOf(p.data.trendNumber);
    const m = marketOf(p.data.trendNumber);
    if (!t || !m || t.status === "retired" || !fresh(t)) continue;
    const pos = { isLong: p.data.isLong, qty: p.data.qty, entryIndex: p.data.entryIndex, margin: p.data.margin, entryFunding: p.data.entryFunding };
    if (liquidatable(pos, m, BigInt(t.index), BigInt(now))) {
      out.push({ key: `liquidate:${p.address}`, kind: "liquidate", reason: `equity ${equity(pos, m, BigInt(t.index), BigInt(now)).equity} below maintenance`, args: { position: p.address, account: p.data.account, trendNumber: p.data.trendNumber, rentPayer: p.data.rentPayer } });
    }
  }

  // Pending perp requests: filled once a newer report exists. An open is refunded after its
  // deadline; a close has none (it fills at the next report, or settles if the trend retired first).
  for (const p of s.positions) {
    if (p.data.state !== 0 && p.data.state !== 2) continue;
    const slot = rawSlot(p.data.slot);
    if (!slot || slot.number !== p.data.trendNumber) {
      // The slot holds another trend now (listed again after its retirement): the open can only be refunded.
      if (p.data.state === 0) out.push({ key: `execute:${p.address}`, kind: "executePerp", reason: "its trend's slot holds another trend", args: { position: p.address, account: p.data.account, trendNumber: p.data.trendNumber, rentPayer: p.data.rentPayer } });
      continue;
    }
    const hist = Array.from({ length: slot.historyLen }, (_, k) => slot.history[(slot.historyHead + k) % slot.history.length]!);
    const newer = hist.some((c) => c.run > p.data.requestRun);
    const retiredTrend = slot.status === 3;
    const late = p.data.state === 0 ? now > Number(p.data.deadline) || retiredTrend : retiredTrend;
    const reason = newer ? "a newer report exists" : p.data.state === 0 ? "deadline passed" : "trend retired";
    if (newer || late) out.push({ key: `execute:${p.address}`, kind: "executePerp", reason, args: { position: p.address, account: p.data.account, trendNumber: p.data.trendNumber, rentPayer: p.data.rentPayer } });
  }

  let retired = 0;
  for (const p of s.positions) {
    if (p.data.state !== 1 || retired >= MAX_RETIRED_SETTLEMENTS) continue;
    if (slotOf(p.data.trendNumber)?.status !== "retired") continue;
    retired++;
    out.push({ key: `settleRetired:${p.address}`, kind: "settleRetired", reason: "trend retired", args: { position: p.address, account: p.data.account, trendNumber: p.data.trendNumber, rentPayer: p.data.rentPayer } });
  }

  // Settling also releases the series' hold on its stored settlement, which lets the trend open more.
  for (const v of s.series) {
    const d = v.data;
    if (d.outcome !== 0 || now < Number(d.expiry) + cfg.settleDelaySec) continue;
    const slot = rawSlot(d.slot);
    const settled = !!slot && slot.number === d.trendNumber && slot.status !== 0 && settlementOf(slot, d.expiry).finalized;
    if (settled || now >= Number(d.expiry) + VOID_GRACE) out.push({ key: `settle:${d.id}`, kind: "settleSeries", reason: settled ? "settlement captured" : "void grace passed", args: { series: v.address } });
  }

  for (const c of s.curves) if (c.data.stage === 1) out.push({ key: `graduate:${c.data.trendNumber}`, kind: "graduate", reason: "curve ready", args: { curve: c.address } });

  // When every live trend went stale together the oracle stopped (an outage, not faded trends):
  // retiring them all would end every market for good, so stale retirement waits.
  const live = reg.trends.filter((t) => t.status !== "retired");
  const outage = live.length > 1 && live.every((t) => now - t.updated_at >= reg.params.staleRetireWindow);
  for (const t of live) {
    const stale = !outage && now - t.updated_at >= reg.params.staleRetireWindow;
    const cooled = t.status === "cooling" && now - t.status_since >= reg.params.retireWindow;
    if (stale || cooled) out.push({ key: `retire:${t.number}`, kind: "retire", reason: stale ? "no update within the stale window" : "cooling for the retire window", args: { slot: t.slot, number: t.number } });
  }

  for (const t of live) {
    if (t.status !== "active" || !fresh(t) || t.index >= INDEX_CAP_UNITS) continue;
    // A trend holding a settlement for every one of its 32 places opens nothing until a series settles (above).
    let room = SETTLED_LEN - liveSettlements(rawSlot(t.slot)!, now);
    for (const w of cfg.windows) {
      if (room <= 0) break;
      const head = s.heads.find((h) => h.data.trendNumber === t.number && Number(h.data.window) === w);
      if (head && now < Number(head.data.latestExpiry)) continue;
      out.push({ key: `open:${t.number}:${w}`, kind: "openSeries", reason: head ? "previous series expired" : "first series", args: { slot: t.slot, number: t.number, window: w } });
      room--;
    }
  }

  for (const v of s.series) {
    if (v.data.outcome === 0 && v.data.market === NONE && now < Number(v.data.expiry) - 60) {
      out.push({ key: `market:${v.data.id}`, kind: "initMarket", reason: "series has no market", args: { series: v.address } });
    }
  }

  if (cfg.coins) {
    const withCurve = new Set(s.curves.map((c) => c.data.trendNumber));
    for (const t of live) if (t.status === "active" && fresh(t) && !withCurve.has(t.number)) out.push({ key: `curve:${t.number}`, kind: "createCurve", reason: "active trend without a coin", args: { slot: t.slot, number: t.number } });
  }

  for (const m of s.perpMarkets) {
    const t = slotOf(m.data.trendNumber);
    if (!t || t.status === "retired" || !fresh(t) || (m.data.longQty === 0n && m.data.shortQty === 0n) || Number(m.data.lastMark) === t.index) continue;
    out.push({ key: `poke:${m.data.trendNumber}`, kind: "pokePerp", reason: `mark ${m.data.lastMark} behind index ${t.index}`, args: { market: m.address, slot: t.slot } });
  }

  // Open markets: orders the index left more than the rest band behind are pruned, so far-off
  // orders cannot hold a book's places or its makers' seats (the program checks the same rule).
  let pruning = 0;
  for (const v of s.series) {
    const m = s.liveMarkets.get(v.data.id);
    const t = m ? reg.trends.find((x) => x.slot === v.data.slot && x.number === v.data.trendNumber) : undefined;
    if (!m || !t || t.status === "retired" || !fresh(t)) continue;
    // The registry's fair-value parameters, as the program's prune reads them (today's constants until set).
    const up = fairUpUsdc(BigInt(t.index), v.data.openingIndex, BigInt(Math.max(0, Number(v.data.expiry) - now)), reg.ext?.fair);
    for (let b = 0; b < 4 && pruning < MAX_PRUNES; b++) {
      const bids = b % 2 === 0;
      const side = b < 2 ? 0 : 1;
      const fair = side === 0 ? up : ONE_USDC - up;
      for (const o of m.books[b]!.slice(0, m.len[b])) {
        const price = BigInt(o.tick) * TICK;
        if (bids ? price + REST_BAND >= fair : price <= fair + REST_BAND) continue;
        if (pruning++ >= MAX_PRUNES) break;
        out.push({ key: `prune:${v.data.id}:${b}:${o.seq}`, kind: "pruneOrder", reason: `order at ${o.tick} is more than 0.25 USDC from the implied value`, args: { series: v.address, market: v.data.market, side, dir: bids ? 0 : 1, seq: o.seq } });
      }
    }
  }

  // Expired markets: cancel resting orders, sweep fees, return seat balances, then close.
  for (const v of s.series) {
    const m = s.expiredMarkets.get(v.data.id);
    if (!m) continue;
    const resting = m.len.reduce((a, b) => a + b, 0);
    if (resting > 0) {
      out.push({ key: `cancelExpired:${v.data.id}`, kind: "cancelExpired", reason: `${resting} resting orders`, args: { series: v.address, market: v.data.market } });
      continue;
    }
    if (m.fees > 0n) out.push({ key: `sweep:${v.data.id}`, kind: "sweepFees", reason: "fees to sweep", args: { series: v.address, market: v.data.market } });
    const seats = m.seats.filter((x) => x.owner !== NONE);
    for (const seat of seats.slice(0, 8)) out.push({ key: `collect:${v.data.id}:${seat.owner}`, kind: "collect", reason: "return a seat's balances", args: { series: v.address, seriesId: v.data.id, market: v.data.market, account: seat.owner } });
    if (seats.length === 0 && m.fees === 0n) out.push({ key: `close:${v.data.id}`, kind: "closeMarket", reason: "expired and empty", args: { series: v.address, market: v.data.market, rentPayer: m.rentPayer } });
  }
  // Empty positions of finished series: their rent goes back to whoever paid it.
  const finished = new Map(s.series.filter((v) => v.data.outcome !== 0).map((v) => [v.data.id, v.address]));
  let closing = 0;
  for (const p of s.emptyPositions) {
    const series = finished.get(p.data.series);
    if (!series || closing >= MAX_POSITION_CLOSES) continue;
    closing++;
    out.push({ key: `closePos:${p.address}`, kind: "closePosition", reason: "empty position of a finished series", args: { series, position: p.address, rentPayer: p.data.rentPayer } });
  }
  out.push(...countPlan(s));
  return out;
}

/** Registrations per scan, at most (each one creates a small marker account at the keeper's cost). */
export const MAX_REGISTRATIONS = 10;

/**
 * Once the pool is extended, open positions filled before its aggregates began are counted in them
 * (`register_position`, once per epoch), and every slot listed before that is reconciled
 * (`reconcile_perps`) once its counted contracts equal its market's, so the admin can turn the haircut on.
 */
export function countPlan(s: Snapshot): Action[] {
  const e = s.poolExt;
  if (!e) return [];
  const out: Action[] = [];
  let registering = 0;
  for (const p of s.positions) {
    if (p.data.state !== 1 && p.data.state !== 2) continue;
    if (p.data.openedAt > e.since || s.legacy.get(p.address) === e.epoch || registering >= MAX_REGISTRATIONS) continue;
    registering++;
    out.push({ key: `register:${p.address}`, kind: "registerPosition", reason: `filled before the pool's aggregates began (epoch ${e.epoch})`, args: { position: p.address, trendNumber: p.data.trendNumber } });
  }
  if (registering > 0) return out;
  const reg = s.registry;
  for (let slot = 0; slot < reg.raw.slots.length; slot++) {
    const t = reg.raw.slots[slot]!;
    if (t.status === 0 || BigInt(t.number) >= e.sinceNumber) continue;
    const agg = e.slots[slot];
    if (!agg || agg.reconciled === t.number) continue;
    const m = s.perpMarkets.find((x) => x.data.trendNumber === t.number)?.data;
    const [lq, sq] = m ? [m.longQty, m.shortQty] : [0n, 0n];
    const counted = agg.trendNumber === t.number ? [agg.long.qty, agg.short.qty] : [0n, 0n];
    if (counted[0] !== lq || counted[1] !== sq) continue;
    out.push({ key: `reconcile:${slot}:${t.number}`, kind: "reconcilePerps", reason: "every open position of the trend is counted", args: { slot, number: t.number } });
  }
  return out;
}
