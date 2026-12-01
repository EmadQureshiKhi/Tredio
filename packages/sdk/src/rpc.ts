// An RPC client that spreads requests over several Helius keys within each key's limits, rests a
// key that is refused, and falls back to the public endpoint.
//
// Helius Free plan per key (helius.dev/docs/billing): 10 RPC requests a second, 1 sendTransaction a
// second over RPC, getProgramAccounts 5 a second (10 credits), 1M credits a month, HTTP 429 when
// over. Each key here gets a token bucket a little under those limits.
import { createDefaultRpcTransport, createSolanaRpcFromTransport, type RpcTransport } from "@solana/kit";

export type Cluster = "devnet" | "mainnet";

export interface RpcPoolOptions {
  cluster: Cluster;
  heliusKeys?: string[];
  /** Extra endpoints tried after the keys (for example a participant plan's URL). */
  extraUrls?: string[];
  /** Requests a second per key (default 8) and sends a second per key (default 1). */
  rps?: number;
  sendsPerSecond?: number;
  /** How long a key that answers 401, 402 or 403 rests, in ms (default 10 minutes). */
  restMs?: number;
  /** How long one request may wait for an endpoint before it fails, in ms (default 60 s). */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

const PUBLIC: Record<Cluster, string> = { devnet: "https://api.devnet.solana.com", mainnet: "https://api.mainnet-beta.solana.com" };
const HELIUS: Record<Cluster, string> = { devnet: "https://devnet.helius-rpc.com/?api-key=", mainnet: "https://mainnet.helius-rpc.com/?api-key=" };
const SEND_METHODS = new Set(["sendTransaction"]);
const HEAVY = new Set(["getProgramAccounts"]);

class Bucket {
  private tokens: number;
  private at: number;
  constructor(
    private readonly rate: number,
    private readonly now: () => number,
  ) {
    this.tokens = rate;
    this.at = now();
  }
  private refill() {
    const t = this.now();
    this.tokens = Math.min(this.rate, this.tokens + ((t - this.at) / 1000) * this.rate);
    this.at = t;
  }
  take(): boolean {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
  /** Milliseconds until a token is free. */
  wait(): number {
    this.refill();
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.rate) * 1000);
  }
}

export interface Endpoint {
  /** For logs: the provider and a key's last four characters, never the key. */
  label: string;
  url: string;
  reads: Bucket;
  sends: Bucket;
  heavy: Bucket;
  restUntil: number;
  /** 429s in a row; each doubles the rest, from 1 s up to 30 s. */
  strikes: number;
  transport: RpcTransport;
  calls: number;
}

/** Endpoints in order of preference: every Helius key, then extras, then the public endpoint. */
export function endpoints(o: RpcPoolOptions): Endpoint[] {
  const now = o.now ?? Date.now;
  const make = (label: string, url: string, rps: number, sends: number, heavy: number): Endpoint => ({
    label,
    url,
    reads: new Bucket(rps, now),
    sends: new Bucket(sends, now),
    heavy: new Bucket(heavy, now),
    restUntil: 0,
    strikes: 0,
    transport: createDefaultRpcTransport({ url }),
    calls: 0,
  });
  const keys = [...new Set((o.heliusKeys ?? []).map((k) => k.trim()).filter(Boolean))];
  return [
    ...keys.map((k) => make(`helius:...${k.slice(-4)}`, HELIUS[o.cluster] + k, o.rps ?? 8, o.sendsPerSecond ?? 1, 4)),
    ...(o.extraUrls ?? []).map((u, i) => make(`extra:${i}`, u, o.rps ?? 8, o.sendsPerSecond ?? 1, 4)),
    make("public", PUBLIC[o.cluster], 4, 1, 1),
  ];
}

function statusOf(e: unknown): number | null {
  const m = /HTTP error \((\d{3})\)|status(?:Code)?["':\s]+(\d{3})|\b(429|401|402|403)\b/.exec(String((e as Error)?.message ?? e));
  return m ? Number(m[1] ?? m[2] ?? m[3]) : null;
}

/**
 * A transport that rotates over the endpoints: round-robin among those with budget, resting refused
 * ones. While every endpoint is resting or out of budget it waits for the first to come back, so a
 * burst against the public endpoint alone slows down instead of failing; a request fails only after
 * `maxWaitMs`, or at once on an error that is not a refusal.
 */
export function poolTransport(o: RpcPoolOptions): RpcTransport & { endpoints: Endpoint[] } {
  const eps = endpoints(o);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const refusedRest = o.restMs ?? 600_000;
  const maxWait = o.maxWaitMs ?? 60_000;
  const fallback = eps[eps.length - 1]!;
  let next = 0;
  const transport = (async (config: Parameters<RpcTransport>[0]) => {
    const method = (config.payload as { method?: string })?.method ?? "";
    const bucket = (e: Endpoint) => (SEND_METHODS.has(method) ? e.sends : HEAVY.has(method) ? e.heavy : e.reads);
    const deadline = now() + maxWait;
    let lastError: unknown = null;
    for (;;) {
      const t = now();
      // Keys and extras in turn; the public endpoint only when none of them can take the request.
      const ready = eps.filter((e) => e.restUntil <= t);
      const preferred = ready.filter((e) => e !== fallback);
      let pick: Endpoint | undefined;
      for (let k = 0; k < preferred.length && !pick; k++) {
        const e = preferred[(next + k) % preferred.length]!;
        if (bucket(e).take()) pick = e;
      }
      if (!pick && ready.includes(fallback) && bucket(fallback).take()) pick = fallback;
      if (!pick) {
        // Nothing can take the request now: wait for the first endpoint to come off rest or refill.
        const until = Math.min(...eps.map((e) => Math.max(e.restUntil - t, 0) + bucket(e).wait()));
        if (t + until > deadline) throw lastError ?? new Error("every RPC endpoint is resting");
        await sleep(Math.max(until, 10));
        continue;
      }
      next++;
      try {
        pick.calls++;
        const out = await pick.transport(config);
        pick.strikes = 0;
        return out;
      } catch (e) {
        lastError = e;
        const status = statusOf(e);
        if (status === 429 || status === 401 || status === 402 || status === 403) {
          // Refused: rate-limited (back off, doubling), or out of credits or a bad key (rest long).
          pick.strikes = status === 429 ? pick.strikes + 1 : pick.strikes;
          pick.restUntil = now() + (status === 429 ? Math.min(1000 * 2 ** (pick.strikes - 1), 30_000) : refusedRest);
          o.log?.("rpc endpoint resting", { endpoint: pick.label, status, method });
          if (now() > deadline) throw e;
          continue;
        }
        throw e;
      }
    }
  }) as RpcTransport & { endpoints: Endpoint[] };
  transport.endpoints = eps;
  return transport;
}

export function createRpc(o: RpcPoolOptions) {
  return createSolanaRpcFromTransport(poolTransport(o));
}

/** Keys from a comma-separated environment variable. */
export function keysFrom(value: string | undefined): string[] {
  return (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
