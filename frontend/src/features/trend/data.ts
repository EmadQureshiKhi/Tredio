"use client";
import type { Address } from "@solana/kit";
import { useQuery } from "@tanstack/react-query";
import { fetchFairParams, pdas, tredio } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "@/lib/config";
import { COMMITMENT, rpc } from "@/lib/solana/rpc";
import { readBook, readConfig, readCurve, readHolding, readLabels, readPerpMarket, readPerps, readPool, readPosition, readTrendSeries, type SeriesView, usdcAta, tokenBalance } from "@/lib/trade/reads";

/** Live chain state for the trend page, each read refreshed at the pace it moves. */

/** The registry rejects session orders on an index older than this (deployment `stalenessLimit`, seconds). */
export const STALENESS_LIMIT = Number((DEPLOYMENT.params.registry as { stalenessLimit?: number } | undefined)?.stalenessLimit ?? 900);

/** The index the program trades at, in raw units, and whether it is fresh enough for session orders. */
export function indexState(trend: { index: number; updatedAt: number; status: string }, nowSec: number) {
  return { raw: BigInt(Math.round(trend.index * 1e6)), fresh: trend.status !== "retired" && nowSec - trend.updatedAt <= STALENESS_LIMIT };
}

/**
 * The registry's fair-value parameters, which the program anchors session orders and rests orders by
 * (only the registry extension's bytes are read, once a minute; today's constants until the admin sets them).
 */
export function useFairParams() {
  return useQuery({ queryKey: ["fair-params"], staleTime: 60_000, refetchInterval: 60_000, queryFn: () => fetchFairParams(rpc, DEPLOYMENT.accounts.registry as Address, COMMITMENT.commitment) }).data;
}

/** The newest series of each window of a trend. */
export function useSeries(trendNumber: number | undefined) {
  return useQuery({ queryKey: ["series", trendNumber], enabled: trendNumber !== undefined, refetchInterval: 20_000, queryFn: () => readTrendSeries(trendNumber!) });
}

/** A series' order book, every few seconds while on screen. */
export function useBook(market: Address | null | undefined) {
  return useQuery({ queryKey: ["book", market], enabled: Boolean(market), refetchInterval: 5_000, queryFn: () => readBook(market!) });
}

/** Labels of the accounts resting on a book (the house market maker, the demo traders). */
export function useBookLabels(owners: readonly string[]) {
  const key = [...new Set(owners)].sort();
  return useQuery({ queryKey: ["labels", key.join(",")], enabled: key.length > 0, staleTime: 300_000, queryFn: () => readLabels(key) });
}

export function usePosition(account: string | undefined, series: SeriesView | undefined) {
  return useQuery({ queryKey: ["position", account, series?.id.toString()], enabled: Boolean(account) && Boolean(series), refetchInterval: 8_000, queryFn: () => readPosition(account as Address, series!.id) });
}

export function usePerpMarket(trendNumber: number | undefined) {
  return useQuery({ queryKey: ["perp-market", trendNumber], enabled: trendNumber !== undefined, refetchInterval: 10_000, queryFn: () => readPerpMarket(trendNumber!) });
}

/** The program's config (its pause bits, fees), read at most once a minute. */
export function useProgramConfig() {
  return useQuery({ queryKey: ["config"], refetchInterval: 60_000, staleTime: 30_000, queryFn: () => readConfig() });
}

export function usePool() {
  return useQuery({ queryKey: ["pool"], refetchInterval: 30_000, queryFn: () => readPool() });
}

/** The account's perp requests and positions (all trends). */
export function usePerps(account: string | undefined, perpSeq: bigint | undefined) {
  return useQuery({ queryKey: ["perps", account, perpSeq?.toString()], enabled: Boolean(account) && perpSeq !== undefined, refetchInterval: 8_000, queryFn: () => readPerps(account as Address, perpSeq!) });
}

export function useCurve(trendNumber: number | undefined) {
  return useQuery({ queryKey: ["curve", trendNumber], enabled: trendNumber !== undefined, refetchInterval: 8_000, queryFn: () => readCurve(trendNumber!) });
}

export function useHolding(account: string | undefined, trendNumber: number | undefined) {
  return useQuery({ queryKey: ["holding", account, trendNumber], enabled: Boolean(account) && trendNumber !== undefined, refetchInterval: 8_000, queryFn: () => readHolding(account as Address, trendNumber!) });
}

/** USDC a wallet or key holds outside the account (faucet draws, a wallet's own). */
export function useWalletUsdc(owner: string | undefined | null) {
  return useQuery({ queryKey: ["wallet-usdc", owner], enabled: Boolean(owner), refetchInterval: 8_000, queryFn: async () => tokenBalance(await usdcAta(owner as Address)) });
}

/** The trend's own account: its registry slot (perp requests name it), surfacer and review hashes. Fixed once listed. */
export function useTrendAccount(trendNumber: number | undefined) {
  return useQuery({ queryKey: ["trend-account", trendNumber], enabled: trendNumber !== undefined, staleTime: Infinity, queryFn: async () => (await tredio.fetchTrend(rpc, await pdas.trend(trendNumber!), COMMITMENT)).data });
}
