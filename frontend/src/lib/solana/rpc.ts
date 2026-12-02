import { createSolanaRpcFromTransport, type RpcTransport } from "@solana/kit";
import { poolTransport } from "@tredio/sdk/browser";
import { CLUSTER, HELIUS_KEYS, RPC_URLS } from "@/lib/config";

/**
 * The app's one RPC client: Helius browser keys first (each within its rate limits, rested when
 * refused), then any extra endpoints, then the cluster's public endpoint. Reads in the app use
 * `confirmed`, so a trade shows as soon as it lands; `finalized` follows a few seconds later.
 *
 * Public endpoints rate-limit per IP (HTTP 429). A refused request waits and tries again (1, 2, then
 * 4 seconds) before it fails, so a burst of reads slows down instead of breaking a trade. Keep
 * polling modest and batch account reads with `getMultipleAccounts` (`fetchAllMaybe*`).
 */

const BACKOFF_MS = [1_000, 2_000, 4_000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True for an endpoint's rate limit (HTTP 429), however the transport reports it. */
export function isRateLimited(e: unknown): boolean {
  const ctx = (e as { context?: { statusCode?: number } })?.context;
  if (ctx?.statusCode === 429) return true;
  return /\b429\b|Too Many Requests/i.test(String((e as Error)?.message ?? e));
}

function withBackoff(inner: RpcTransport): RpcTransport {
  return (async (config: Parameters<RpcTransport>[0]) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await inner(config);
      } catch (e) {
        if (!isRateLimited(e) || attempt >= BACKOFF_MS.length) throw e;
        await sleep(BACKOFF_MS[attempt]!);
      }
    }
  }) as RpcTransport;
}

export const rpc = createSolanaRpcFromTransport(withBackoff(poolTransport({ cluster: CLUSTER, heliusKeys: [...HELIUS_KEYS], extraUrls: [...RPC_URLS] })));

export type AppRpc = typeof rpc;

export const COMMITMENT = { commitment: "confirmed" as const };
