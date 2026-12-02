"use client";
import { useQueries, useQuery } from "@tanstack/react-query";
import { withFollowDefaults } from "@tredio/autopilot";
import { type Address, isAddress } from "@solana/kit";
import { useAccount } from "@/lib/account/AccountProvider";
import { ApiError, autopilot, type Grant, history, social } from "@/lib/api";
import { BOT_ACCOUNT, isBot } from "@/lib/bot";
import { readAccount } from "@/lib/trade/reads";
import { baseIdentifier } from "@/lib/trends";

/** Queries for Autopilot, copy-trading and the caller screens, keyed by account. */

export { BOT_ACCOUNT, isBot };

/** A trend's attention perp as Autopilot lists it (backend `/v1/autopilot/markets`): the perp's price is the index, in points. */
export interface AttentionMarket {
  identifier: string;
  number: number;
  status: "active" | "cooling";
  /** The attention index now, in points (0 to 100). */
  index: number;
  updatedAt: number;
  maxLeverage: number;
}

/** The attention perps Autopilot trades: every live trend's. */
export function useAttentionMarkets() {
  return useQuery({ queryKey: ["autopilot-markets"], queryFn: () => autopilot.markets(), refetchInterval: 30_000, staleTime: 15_000 });
}

/** A trend's attention perp from the same list, by its identifier or its base identifier. */
export function useAttentionMarket(identifier: string | null | undefined) {
  const markets = useAttentionMarkets();
  const base = identifier ? baseIdentifier(identifier) : null;
  const m = base ? (markets.data?.markets.filter((x) => baseIdentifier(x.identifier) === base).sort((a, b) => b.number - a.number)[0] ?? null) : null;
  return { data: m, isLoading: markets.isLoading };
}

export function useRules() {
  const { address, backendReady } = useAccount();
  return useQuery({ queryKey: ["ap-rules", address], queryFn: () => autopilot.rules(), enabled: backendReady && Boolean(address), refetchInterval: 20_000 });
}

export function useRuleDetail(id: number | null) {
  const { address, backendReady } = useAccount();
  return useQuery({
    queryKey: ["ap-rule", address, id],
    queryFn: () => autopilot.rule(id!),
    enabled: backendReady && id !== null && Number.isInteger(id),
    refetchInterval: 10_000,
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 1,
  });
}

/** Details (stats, last audit event) for each rule in a list, refreshed together. */
export function useRuleDetails(ids: number[]) {
  const { address, backendReady } = useAccount();
  return useQueries({
    queries: ids.map((id) => ({ queryKey: ["ap-rule", address, id], queryFn: () => autopilot.rule(id), enabled: backendReady, refetchInterval: 20_000 })),
  });
}

/** An account's Autopilot record (rules and copies it ran), public. */
export function usePerformance(owner: string | null | undefined) {
  return useQuery({
    queryKey: ["ap-performance", owner],
    queryFn: () => autopilot.performance(owner!),
    enabled: Boolean(owner),
    refetchInterval: 30_000,
  });
}

export function useFollows() {
  const { address, backendReady } = useAccount();
  return useQuery({
    queryKey: ["follows", address],
    queryFn: () => autopilot.follows(),
    // Follows stored before slippage and the loss cap read with their defaults.
    select: (d) => ({ follows: d.follows.map((f) => ({ ...f, settings: withFollowDefaults(f.settings) })) }),
    enabled: backendReady && Boolean(address),
    refetchInterval: 20_000,
  });
}

export type { CopyLeaderRow as CopyLeader } from "@/lib/api";

/** The traders to copy (backend `/v1/autopilot/leaders`, from the indexer; 503 while it is not set up). */
export function useCopyLeaders() {
  return useQuery({ queryKey: ["copy-leaders"], queryFn: () => autopilot.leaders(), refetchInterval: 60_000, retry: (n, e) => !(e instanceof ApiError && e.status === 503) && n < 1 });
}

export function useLeaderboard() {
  return useQuery({ queryKey: ["callers-leaderboard"], queryFn: () => social.leaderboard(), refetchInterval: 30_000 });
}

/** Traders across every product, by realized PnL (from the indexer; 503 while it is not set up). */
export function useTraders() {
  return useQuery({ queryKey: ["leaderboard-traders"], queryFn: () => history.traders(), refetchInterval: 60_000, retry: (n, e) => !(e instanceof ApiError && e.status === 503) && n < 1 });
}

/** One account's record across every product, from the indexer. */
export function useAccountHistory(account: string | null | undefined) {
  return useQuery({
    queryKey: ["account-history", account],
    queryFn: () => history.account(account!),
    enabled: Boolean(account),
    refetchInterval: 60_000,
    retry: (n, e) => !(e instanceof ApiError && (e.status === 503 || e.status === 404)) && n < 1,
  });
}

export function useCaller(idOrHandle: string | null | undefined) {
  return useQuery({
    // Handles are case-insensitive; identities are base58 addresses, which are not.
    queryKey: ["caller", idOrHandle && isAddress(idOrHandle) ? idOrHandle : idOrHandle?.toLowerCase()],
    queryFn: () => social.caller(isAddress(idOrHandle!) ? idOrHandle! : idOrHandle!.toLowerCase()),
    enabled: Boolean(idOrHandle),
    refetchInterval: 30_000,
    retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 1,
  });
}

/**
 * Autopilot's access to the account, as the chain sees it: the API records the grant, the account
 * holds the session for the executor's key. A session revoked or expired on chain no longer trades,
 * whatever the API says.
 */
export type GrantState = "none" | "active" | "expired" | "revoked";
export interface GrantView {
  state: GrantState;
  sessionKey: string | null;
  validUntil: number;
  /** USDC the session may move per UTC day. */
  dailyCap: number;
  /** USDC moved so far today. */
  spentToday: number;
  /** The action bits the session holds on chain. */
  allowed: number;
  backend: Grant | null;
}

const NONE: GrantView = { state: "none", sessionKey: null, validUntil: 0, dailyCap: 0, spentToday: 0, allowed: 0, backend: null };

export async function loadGrant(account: string): Promise<GrantView> {
  let grant = (await autopilot.grant()).grant;
  if (!grant) return NONE;
  const now = Math.floor(Date.now() / 1000);
  const read = async () => (await readAccount(account as Address))?.sessions.find((x) => x.key === grant!.sessionKey) ?? null;
  let onChain = await read();
  // A grant added on chain whose confirmation never reached the API: finish it now.
  if (grant.status === "pending" && onChain && Number(onChain.expires) > now) grant = await autopilot.confirmGrant().then((r) => r.grant, () => grant!);
  // A request the owner never signed (declined, or refused on chain) grants nothing: it reads as none.
  if (grant.status === "pending") return { ...NONE, backend: grant };
  onChain = onChain ?? (await read());
  const today = Math.floor(now / 86_400);
  const base = {
    sessionKey: grant.sessionKey,
    validUntil: onChain ? Number(onChain.expires) : grant.validUntil,
    dailyCap: Number(onChain?.dailyCap ?? BigInt(grant.dailyCap)) / 1e6,
    spentToday: onChain && Number(onChain.day) === today ? Number(onChain.spent) / 1e6 : 0,
    allowed: onChain?.allowed ?? grant.allowed,
    backend: grant,
  };
  if (!onChain || grant.status === "revoked") return { ...base, state: "revoked" };
  if (Number(onChain.expires) <= now || grant.status === "expired") return { ...base, state: "expired" };
  return { ...base, state: "active" };
}

export function useGrant() {
  const { address, backendReady } = useAccount();
  return useQuery({ queryKey: ["ap-grant", address], queryFn: () => loadGrant(address!), enabled: backendReady && Boolean(address), refetchInterval: 30_000 });
}

/** Autopilot refuses to enable rules on a grant with less than an hour left. */
export const grantUsable = (g: GrantView | undefined) => g?.state === "active" && g.validUntil > Date.now() / 1000 + 3600;
