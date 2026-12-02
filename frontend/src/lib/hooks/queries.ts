"use client";
import type { Address } from "@solana/kit";
import { useQuery } from "@tanstack/react-query";
import { system, trends } from "@/lib/api";
import { USDC_DECIMALS } from "@/lib/config";
import { readAccount } from "@/lib/trade/reads";

/** Shared queries: one cache entry per resource, refreshed at the pace its data moves. */

export function useTrends() {
  return useQuery({ queryKey: ["trends"], queryFn: () => trends.list(), refetchInterval: 15_000 });
}

export function useTrend(identifier: string) {
  return useQuery({ queryKey: ["trend", identifier], queryFn: () => trends.get(identifier), refetchInterval: 15_000 });
}

export function useUpcoming() {
  return useQuery({ queryKey: ["upcoming"], queryFn: () => trends.upcoming(), refetchInterval: 60_000 });
}

/** The trading account on chain (USDC, sessions, perp count), refreshed every few seconds while signed in. */
export function useTradingAccount(account: string | undefined) {
  return useQuery({ queryKey: ["account", account], enabled: Boolean(account), refetchInterval: 8_000, queryFn: () => readAccount(account as Address) });
}

/** USDC the trading account holds in the program's vault. */
export function useUsdcBalance(account: string | undefined) {
  const q = useTradingAccount(account);
  const raw = q.data?.usdc ?? (q.data === null ? 0n : undefined);
  return { ...q, data: raw === undefined ? undefined : { raw, value: Number(raw) / 10 ** USDC_DECIMALS } };
}

export function useSystemStatus() {
  return useQuery({ queryKey: ["status"], queryFn: () => system.status(), refetchInterval: 30_000, retry: false });
}
