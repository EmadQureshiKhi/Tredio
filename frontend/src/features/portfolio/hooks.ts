"use client";
import type { Address } from "@solana/kit";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { equity as perpEquity, pdas, tredio } from "@tredio/sdk/browser";
import { useCallback, useMemo } from "react";
import { useAccount } from "@/lib/account/AccountProvider";
import { ApiError, autopilot, history, type IndexedOutcomeHolding, type Trend, trends as trendsApi } from "@/lib/api";
import { useTradingAccount } from "@/lib/hooks/queries";
import { COMMITMENT, rpc } from "@/lib/solana/rpc";
import { mid } from "@/lib/trade/math";
import { type Book, coinSpot, fetchPositions, COIN_STAGES, decodeBook, ownOrders, type OwnOrder, type PerpView, readEarner, readPerps, readSeriesByIds, readSeriesOfTrends, type SeriesView, sessionsOf } from "@/lib/trade/reads";
import { portfolioKey } from "./keys";
import { outcomeValue, toUsdc } from "./math";

/**
 * The portfolio's data, read live from Solana (the trading account, positions, books, perps,
 * coins), with the indexer's history for series held earlier and each holding's average cost.
 * Reads are batched into `getMultipleAccounts` calls; positions refresh every few seconds, slower
 * holdings every half minute, and everything right after a trade.
 */

export { portfolioKey } from "./keys";

const FAST = "fast";
const SLOW = "slow";

export function useAllTrends() {
  return useQuery({ queryKey: ["trends", "all"], queryFn: () => trendsApi.list(true), refetchInterval: 30_000, placeholderData: keepPreviousData });
}

export interface OutcomeHolding extends SeriesView {
  trendInfo: Trend | null;
  up: bigint;
  down: bigint;
  upMid: number | null;
  downMid: number | null;
  /** USDC, or null while part of it has no price. */
  value: number | null;
  sets: bigint;
  /** The indexer's average-cost book of each side, when it covers the holding. */
  cost: { up: bigint | null; down: bigint | null };
  /** "open" trading, "settling" (ended, outcome not in yet), "settled". */
  phase: "open" | "settling" | "settled";
}

/** A resting order of the account, with its series. */
export interface OpenOrder extends OwnOrder {
  series: SeriesView;
  trendInfo: Trend | null;
}

/** Series the account holds and its resting orders: the indexer's list (old ones included) and the current series of every live trend. */
async function readOutcomes(account: Address, list: readonly Trend[], indexed: readonly IndexedOutcomeHolding[]): Promise<{ holdings: OutcomeHolding[]; orders: OpenOrder[]; seats: Array<{ series: SeriesView; usdc: bigint; up: bigint; down: bigint }> }> {
  const live = list.filter((t) => t.status !== "retired");
  // Every live trend's current series in two batch reads (heads, then series), not two per trend.
  const current = [...(await readSeriesOfTrends(live.map((t) => t.number))).values()].flat();
  const known = new Map(current.map((s) => [s.id.toString(), s]));
  const extra = indexed.map((h) => BigInt(h.series)).filter((id) => !known.has(id.toString()));
  if (extra.length) for (const [id, s] of await readSeriesByIds(extra).catch(() => new Map<string, SeriesView>())) known.set(id, s);
  const series = [...known.values()];
  const positions = await fetchPositions(await Promise.all(series.map((s) => pdas.position(account, s.id))));
  const now = Date.now() / 1000;
  // Books of series still trading: prices for open holdings, and this account's resting orders.
  const trading = series.filter((s) => s.outcome === "open" && s.expiry > now && s.market);
  const markets = trading.length ? await tredio.fetchAllMaybeMarket(rpc, trading.map((s) => s.market!), COMMITMENT) : [];
  const books = new Map<string, Book>();
  markets.forEach((m, i) => {
    if (m.exists) books.set(trading[i]!.id.toString(), decodeBook(m.data));
  });
  const trendOf = (s: SeriesView) => list.find((t) => t.number === s.trendNumber) ?? null;
  const holdings: OutcomeHolding[] = [];
  series.forEach((s, i) => {
    const p = positions[i];
    if (!p?.exists || (p.data.up === 0n && p.data.down === 0n)) return;
    const { up, down } = p.data;
    const book = books.get(s.id.toString());
    const sideMid = (side: "up" | "down") => {
      const m = book ? mid(book.orders[side].bids, book.orders[side].asks).mid : null;
      return m === null ? null : m / 1000;
    };
    const upMid = sideMid("up");
    const downMid = sideMid("down");
    const { value, sets } = outcomeValue({ up, down, outcome: s.outcome, upMid, downMid });
    const ix = indexed.find((h) => BigInt(h.series) === s.id);
    holdings.push({
      ...s,
      trendInfo: trendOf(s),
      up,
      down,
      upMid,
      downMid,
      value,
      sets,
      cost: { up: ix && BigInt(ix.upPosition) === up ? BigInt(ix.upCostBasis) : null, down: ix && BigInt(ix.downPosition) === down ? BigInt(ix.downCostBasis) : null },
      phase: s.outcome !== "open" ? "settled" : s.expiry <= now ? "settling" : "open",
    });
  });
  const orders: OpenOrder[] = [];
  const seats: Array<{ series: SeriesView; usdc: bigint; up: bigint; down: bigint }> = [];
  for (const s of trading) {
    const book = books.get(s.id.toString());
    if (!book) continue;
    for (const o of ownOrders(book, account)) orders.push({ ...o, series: s, trendInfo: trendOf(s) });
    const seat = book.seats.find((x) => x.owner === account);
    if (seat && (seat.usdc > 0n || seat.up > 0n || seat.down > 0n)) seats.push({ series: s, usdc: seat.usdc, up: seat.up, down: seat.down });
  }
  return { holdings, orders, seats };
}

export interface PerpHolding extends PerpView {
  trendInfo: Trend | null;
  /** Index points now. */
  index: number;
  market: tredio.PerpMarket | null;
  /** Equity at the index now, funding included (USDC raw); the escrowed margin while opening. */
  equity: bigint;
}

async function readPerpHoldings(account: Address, perpSeq: bigint, list: readonly Trend[]): Promise<PerpHolding[]> {
  const perps = await readPerps(account, perpSeq);
  if (perps.length === 0) return [];
  const numbers = [...new Set(perps.map((p) => p.trendNumber))];
  const markets = await tredio.fetchAllMaybePerpMarket(rpc, await Promise.all(numbers.map((n) => pdas.perpMarket(n))), COMMITMENT);
  const now = BigInt(Math.floor(Date.now() / 1000));
  return perps.map((p) => {
    const trendInfo = list.find((t) => t.number === p.trendNumber) ?? null;
    const m = markets[numbers.indexOf(p.trendNumber)];
    const market = m?.exists ? m.data : null;
    const index = trendInfo?.index ?? Number(p.entryIndex) / 1e6;
    const eq = p.state !== "pending-open" && market ? perpEquity({ isLong: p.isLong, qty: p.qty, entryIndex: p.entryIndex, margin: p.margin, entryFunding: p.entryFunding }, market, BigInt(Math.round(index * 1e6)), now).equity : p.margin;
    return { ...p, trendInfo, index, market, equity: eq };
  });
}

export interface CoinHolding {
  trendNumber: number;
  trendInfo: Trend | null;
  mint: string;
  balance: bigint;
  /** USDC per coin. */
  spot: number;
  value: number | null;
  stage: "curve" | "graduating" | "pool";
}

async function readCoinHoldings(account: Address, list: readonly Trend[]): Promise<CoinHolding[]> {
  const numbers = list.map((t) => t.number);
  if (numbers.length === 0) return [];
  const [holdings, curves] = await Promise.all([
    tredio.fetchAllMaybeHolding(rpc, await Promise.all(numbers.map((n) => pdas.holding(account, n))), COMMITMENT),
    tredio.fetchAllMaybeCurve(rpc, await Promise.all(numbers.map(async (n) => (await tredio.findCurvePda({ trendNumber: n }))[0])), COMMITMENT),
  ]);
  const out: CoinHolding[] = [];
  holdings.forEach((h, i) => {
    const c = curves[i];
    if (!h.exists || h.data.coins === 0n || !c?.exists) return;
    const spot = coinSpot(c.data);
    out.push({ trendNumber: numbers[i]!, trendInfo: list[i] ?? null, mint: c.data.mint, balance: h.data.coins, spot, value: spot > 0 ? (Number(h.data.coins) / 1e6) * spot : null, stage: COIN_STAGES[c.data.stage] ?? "curve" });
  });
  return out;
}

export function usePortfolioData() {
  const account = useAccount();
  const address = account.address as Address | undefined;
  const trends = useAllTrends();
  const list = trends.data?.trends;
  const trendKey = useMemo(() => (list ?? []).map((t) => t.number).join(","), [list]);
  const key = portfolioKey(address);
  const enabled = Boolean(address) && Boolean(list);

  const acct = useTradingAccount(address);
  const indexed = useQuery({
    queryKey: [...key, "history", "outcomes"],
    enabled: Boolean(address),
    refetchInterval: 30_000,
    retry: (n, e) => n < 1 && !(e instanceof ApiError && (e.status === 404 || e.status === 503)),
    queryFn: () => history.outcomes(address!),
  });
  const indexedRows = indexed.data?.holdings;
  const outcomes = useQuery({
    // The indexed list changes rarely; its size in the key reads a newly found series at once.
    queryKey: [...key, FAST, "outcomes", trendKey, indexedRows?.length ?? 0],
    enabled,
    refetchInterval: 8_000,
    placeholderData: keepPreviousData,
    queryFn: () => readOutcomes(address!, list!, indexedRows ?? []),
  });
  const perpSeq = acct.data?.perpSeq;
  const perps = useQuery({
    queryKey: [...key, FAST, "perps", trendKey, perpSeq?.toString()],
    enabled: enabled && perpSeq !== undefined,
    refetchInterval: 6_000,
    placeholderData: keepPreviousData,
    queryFn: () => readPerpHoldings(address!, perpSeq!, list!),
  });
  const coins = useQuery({ queryKey: [...key, SLOW, "coins", trendKey], enabled, refetchInterval: 20_000, placeholderData: keepPreviousData, queryFn: () => readCoinHoldings(address!, list!) });
  const curation = useQuery({ queryKey: [...key, SLOW, "curation"], enabled: Boolean(address), refetchInterval: 30_000, placeholderData: keepPreviousData, queryFn: () => readEarner(address!) });
  const sessions = useMemo(() => (acct.data ? sessionsOf(acct.data) : []), [acct.data]);

  // Autopilot's public record of this account, when it has one.
  const performance = useQuery({ queryKey: [...key, "performance"], enabled: Boolean(address), refetchInterval: 60_000, retry: false, queryFn: () => autopilot.performance(address!) });

  return { account, address, trends, acct, outcomes, perps, coins, curation, sessions, performance };
}

/** Refreshes everything the portfolio shows right away (after a trade lands). */
export function useRefreshPortfolio() {
  const qc = useQueryClient();
  const { address } = useAccount();
  return useCallback(() => {
    void qc.invalidateQueries({ queryKey: portfolioKey(address) }, { cancelRefetch: false });
    void qc.invalidateQueries({ queryKey: ["account"] });
  }, [qc, address]);
}

export type PortfolioData = ReturnType<typeof usePortfolioData>;
export { toUsdc };
