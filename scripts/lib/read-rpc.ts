/**
 * The RPC client of the read-only checks (`pnpm verify`, `pnpm audit:index`, `pnpm claims` and
 * `pnpm verify:enclave`, and `pnpm judge` through them), and the one line saying where reads go:
 *
 * - With HELIUS_API_KEYS or SOLANA_RPC_URLS (comma-separated): those providers, then Solana's public endpoint.
 * - Otherwise: Tredio's read-only relay (the API's `POST /v1/rpc`, which reads through the API's
 *   own keys; TREDIO_RPC_RELAY names another), then Solana's public endpoint for anything the relay
 *   declines, and for everything while the relay is down.
 * - With `--direct`: Solana's public endpoint only, so no answer depends on a Tredio server.
 *
 * The relay only carries bytes: every signature, hash and signer set is still checked here, against
 * the repository. What it could do is leave out or hold back state (a recent transaction, a newer
 * balance); `--direct` takes it out of the picture.
 */
import { type Cluster, createRpc, keysFrom } from "@tredio/sdk";

/** Tredio's relay per cluster. #mainnet: none until the mainnet API serves one. */
export const RELAY: Record<Cluster, string | null> = { devnet: "https://api.tredio.bid/v1/rpc", mainnet: null };

/** How much slower reading only the public endpoint is, measured with `pnpm judge --quick` on 2026-12-04 (198 s direct, 27 s through a relay). */
export const DIRECT_COST = "roughly 3 to 4 minutes for pnpm judge's network checks instead of about 30 seconds";

/** Where reads go for this process: the configured providers, Tredio's relay, or Solana's public endpoint alone. */
export function rpcRoute(cluster: Cluster) {
  const direct = process.argv.includes("--direct");
  const heliusKeys = keysFrom(process.env.HELIUS_API_KEYS);
  const extraUrls = keysFrom(process.env.SOLANA_RPC_URLS);
  const own = heliusKeys.length > 0 || extraUrls.length > 0;
  const relay = direct || own ? null : process.env.TREDIO_RPC_RELAY?.trim() || RELAY[cluster];
  const note = own
    ? `RPC: the providers in HELIUS_API_KEYS / SOLANA_RPC_URLS, then Solana's public ${cluster} endpoint${direct ? " (--direct applies only without them)" : ""}.`
    : relay
      ? `RPC: reads go through Tredio's read-only relay (${relay}) for speed, then Solana's public endpoint for anything it declines; it only carries bytes, and every signature and hash is checked here. Add --direct to read only Solana's public endpoint, so nothing depends on a Tredio server (slower: ${DIRECT_COST}).`
      : `RPC: only Solana's public ${cluster} endpoint${direct ? " (--direct)" : ""}, so nothing depends on a Tredio server (slower: ${DIRECT_COST}).`;
  return { heliusKeys, extraUrls, relay, note };
}

export function readRpc(cluster: Cluster, o: { maxWaitMs?: number } = {}) {
  const route = rpcRoute(cluster);
  // `pnpm judge` says it once for all its checks.
  if (process.env.TREDIO_RPC_QUIET !== "1") console.log(route.note);
  // When the relay first fails or refuses, say so once: the run then waits on the public endpoint's limits.
  let said = false;
  const log = (_msg: string, f: Record<string, unknown>) => {
    if (said || f.endpoint !== "tredio-relay") return;
    said = true;
    console.log(`RPC: Tredio's relay ${typeof f.status === "number" ? `answered HTTP ${f.status}` : "did not answer"}, so reads go to Solana's public endpoint while it rests (slower).`);
  };
  return createRpc({ cluster, heliusKeys: route.heliusKeys, extraUrls: route.extraUrls, relayUrl: route.relay ?? undefined, maxWaitMs: o.maxWaitMs, log });
}
