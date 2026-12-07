// An RPC client that spreads requests over several Helius keys within each key's limits, rests a
// key that is refused, and falls back to the public endpoint.
//
// Helius Free plan per key (helius.dev/docs/billing): 10 RPC requests a second, 1 sendTransaction a
// second over RPC, getProgramAccounts 5 a second (10 credits), 1M credits a month, HTTP 429 when
// over. Each key here gets a token bucket a little under those limits.
//
// Tredio's read-only relay (the API's `POST /v1/rpc`, backend/src/api/rpc-relay.ts) can stand
// between the keys and the public endpoint, for readers without a key of their own: it forwards
// reads through the API's own keys and carries the bytes as they came. Whatever it declines or
// cannot answer goes on to the public endpoint, so it only ever makes reads faster.
import { createDefaultRpcTransport, createSolanaRpcFromTransport, type RpcTransport } from "@solana/kit";

export type Cluster = "devnet" | "mainnet";

export interface RpcPoolOptions {
  cluster: Cluster;
  heliusKeys?: string[];
  /** Extra endpoints tried after the keys (for example a participant plan's URL). */
  extraUrls?: string[];
  /**
   * Tredio's read-only relay, tried after the keys and extras and before the public endpoint. A
   * request it declines (a send, a method or a size it does not carry) goes on to the next endpoint,
   * and when the relay fails (unreachable, an HTTP error, a timeout) it rests for `relayRestMs`.
   */
  relayUrl?: string;
  /** Requests a second sent to the relay (default 10, the relay's limit per address). */
  relayRps?: number;
  /** How long the relay rests after it failed, in ms (default 60 s). */
  relayRestMs?: number;
  /** How long one request to the relay may take before the next endpoint is asked, in ms (default 30 s). */
  relayTimeoutMs?: number;
  /** Whether Solana's public endpoint comes last (default true). */
  publicFallback?: boolean;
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
  /** A Helius key, an extra endpoint, Tredio's relay, or Solana's public endpoint. */
  kind: "key" | "extra" | "relay" | "public";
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

/** Endpoints in order of preference: every Helius key, then extras, then Tredio's relay, then the public endpoint. */
export function endpoints(o: RpcPoolOptions): Endpoint[] {
  const now = o.now ?? Date.now;
  const make = (kind: Endpoint["kind"], label: string, url: string, rps: number, sends: number, heavy: number): Endpoint => ({
    label,
    kind,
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
    ...keys.map((k) => make("key", `helius:...${k.slice(-4)}`, HELIUS[o.cluster] + k, o.rps ?? 8, o.sendsPerSecond ?? 1, 4)),
    ...(o.extraUrls ?? []).map((u, i) => make("extra", `extra:${i}`, u, o.rps ?? 8, o.sendsPerSecond ?? 1, 4)),
    ...(o.relayUrl ? [make("relay", "tredio-relay", o.relayUrl, o.relayRps ?? 10, 1, 2)] : []),
    ...(o.publicFallback === false ? [] : [make("public", "public", PUBLIC[o.cluster], 4, 1, 1)]),
  ];
}

/** The HTTP status behind a transport error, however the transport reports it, or null. */
export function statusOf(e: unknown): number | null {
  const ctx = (e as { context?: { statusCode?: unknown } })?.context?.statusCode;
  if (typeof ctx === "number") return ctx;
  const m = /HTTP error \((\d{3})\)|status(?:Code)?["':\s]+(\d{3})|\b(429|401|402|403)\b/.exec(String((e as Error)?.message ?? e));
  return m ? Number(m[1] ?? m[2] ?? m[3]) : null;
}

/** The caller's own abort (its signal), which no endpoint is to blame for. */
const isAbort = (e: unknown) => (e as { name?: unknown } | null)?.name === "AbortError";

/** The relay declined a request it does not carry (its JSON-RPC error names `data.relay`): the next endpoint gets it. */
class Declined extends Error {}

/** The caller gave up on a request while the relay had it: that is no failure of the relay's. */
class CallerAborted extends Error {
  constructor(readonly original: unknown) {
    super("aborted");
  }
}

/** A response over the forwarder's size limit. */
export class ResponseTooLarge extends Error {
  constructor(readonly maxBytes: number) {
    super(`the response is over ${maxBytes} bytes`);
  }
}

/** An upstream answer that was not HTTP 200; the message names only the status, never the URL. */
export class UpstreamHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP error (${status})`);
  }
}

/** POSTs `body` and reads the answer as text, stopping (and failing) once it passes `maxBytes`. */
async function postCapped(url: string, body: string, maxBytes: number, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body, signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new UpstreamHttpError(res.status);
  }
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new ResponseTooLarge(maxBytes);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLarge(maxBytes);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export interface PoolTransport extends RpcTransport {
  endpoints: Endpoint[];
  /**
   * Sends one JSON-RPC request (its JSON text, and its method for the budgets) through the keys and
   * extras only, never the relay or the public endpoint, and answers the response's text exactly as
   * the endpoint sent it. Throws ResponseTooLarge past `maxBytes`, UpstreamHttpError, or the timeout's
   * abort; when no key or extra endpoint is configured, it throws at once.
   */
  forward(request: { method: string; body: string }, o: { maxBytes: number; timeoutMs: number; maxWaitMs: number }): Promise<string>;
}

/**
 * A transport that rotates over the endpoints: round-robin among those with budget, resting refused
 * ones. While every endpoint is resting or out of budget it waits for the first to come back, so a
 * burst against the public endpoint alone slows down instead of failing; a request fails only after
 * `maxWaitMs`, or at once on the public endpoint's own error that is not a refusal. A key, an extra
 * endpoint or the relay that fails (unreachable, a server error) rests and passes the request on.
 */
export function poolTransport(o: RpcPoolOptions): PoolTransport {
  const eps = endpoints(o);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const refusedRest = o.restMs ?? 600_000;
  const relayRest = o.relayRestMs ?? 60_000;
  const relayTimeout = o.relayTimeoutMs ?? 30_000;
  const maxWait = o.maxWaitMs ?? 60_000;
  const fallback = eps.find((e) => e.kind === "public") ?? null;
  let next = 0;

  /** Runs `call` on the first endpoint with budget, as above; `skip` names endpoints this request may not use. */
  async function through<T>(method: string, call: (e: Endpoint) => Promise<T>, skip: Set<Endpoint>, wait: number): Promise<T> {
    const bucket = (e: Endpoint) => (SEND_METHODS.has(method) ? e.sends : HEAVY.has(method) ? e.heavy : e.reads);
    const deadline = now() + wait;
    let lastError: unknown = null;
    for (;;) {
      const t = now();
      const usable = eps.filter((e) => !skip.has(e));
      if (usable.length === 0) throw lastError ?? new Error("no RPC endpoint can take this request");
      // Keys, extras and the relay in turn; the public endpoint only when none of them can take the request.
      const ready = usable.filter((e) => e.restUntil <= t);
      const preferred = ready.filter((e) => e !== fallback);
      let pick: Endpoint | undefined;
      for (let k = 0; k < preferred.length && !pick; k++) {
        const e = preferred[(next + k) % preferred.length]!;
        if (bucket(e).take()) pick = e;
      }
      if (!pick && fallback && ready.includes(fallback) && bucket(fallback).take()) pick = fallback;
      if (!pick) {
        // Nothing can take the request now: wait for the first endpoint to come off rest or refill.
        const until = Math.min(...usable.map((e) => Math.max(e.restUntil - t, 0) + bucket(e).wait()));
        if (t + until > deadline) throw lastError ?? new Error("every RPC endpoint is resting");
        await sleep(Math.max(until, 10));
        continue;
      }
      next++;
      try {
        pick.calls++;
        const out = await call(pick);
        pick.strikes = 0;
        return out;
      } catch (e) {
        if (e instanceof CallerAborted) throw e.original;
        lastError = e;
        if (e instanceof Declined) {
          skip.add(pick);
          continue;
        }
        const status = statusOf(e);
        if (status === 429 || status === 401 || status === 402 || status === 403) {
          // Refused: rate-limited (back off, doubling), or out of credits or a bad key (rest long).
          pick.strikes = status === 429 ? pick.strikes + 1 : pick.strikes;
          pick.restUntil = now() + (status === 429 ? Math.min(1000 * 2 ** (pick.strikes - 1), 30_000) : refusedRest);
          o.log?.("rpc endpoint resting", { endpoint: pick.label, status, method });
          if (now() > deadline) throw e;
          continue;
        }
        if ((pick.kind === "key" || pick.kind === "extra") && (status === null || status >= 500) && !isAbort(e)) {
          // A key's or extra endpoint's own failure (a dropped connection, a server error): it rests briefly,
          // doubling, and this request goes to the next endpoint (never back to this one), so one provider's
          // hiccup never fails a read; with no other endpoint it fails at once, as before. A send that may
          // have gone out is safe to send again: it carries the same signature.
          pick.strikes += 1;
          pick.restUntil = now() + Math.min(5_000 * 2 ** (pick.strikes - 1), 120_000);
          o.log?.("rpc endpoint resting", { endpoint: pick.label, status, method });
          skip.add(pick);
          continue;
        }
        if (pick.kind === "relay") {
          // The relay is down, not deployed (404), failing or slow: the next endpoint answers, and the relay rests.
          pick.restUntil = now() + relayRest;
          o.log?.("rpc relay resting", { endpoint: pick.label, status, method });
          continue;
        }
        throw e;
      }
    }
  }

  /** One request to the relay, within its timeout; an answer it declined passes the request on. */
  async function viaRelay(e: Endpoint, config: Parameters<RpcTransport>[0]): Promise<unknown> {
    const timeout = AbortSignal.timeout(relayTimeout);
    const out = await e.transport({ ...config, signal: config.signal ? AbortSignal.any([config.signal, timeout]) : timeout });
    const relay = (out as { error?: { data?: { relay?: unknown } } } | null)?.error?.data?.relay;
    if (relay !== undefined) throw new Declined(String(relay));
    return out;
  }

  const transport = (async (config: Parameters<RpcTransport>[0]) => {
    const method = (config.payload as { method?: string })?.method ?? "";
    // The relay carries reads only, so a send never goes to it.
    const skip = new Set(SEND_METHODS.has(method) ? eps.filter((e) => e.kind === "relay") : []);
    return through(
      method,
      async (e) => {
        if (e.kind !== "relay") return e.transport(config);
        try {
          return await viaRelay(e, config);
        } catch (err) {
          if (config.signal?.aborted) throw new CallerAborted(err);
          throw err;
        }
      },
      skip,
      maxWait,
    );
  }) as PoolTransport;
  transport.endpoints = eps;
  transport.forward = (request, f) =>
    through(
      request.method,
      (e) => postCapped(e.url, request.body, f.maxBytes, AbortSignal.timeout(f.timeoutMs)),
      new Set(eps.filter((e) => e.kind === "relay" || e.kind === "public")),
      f.maxWaitMs,
    );
  return transport;
}

export function createRpc(o: RpcPoolOptions) {
  return createSolanaRpcFromTransport(poolTransport(o));
}

/** Keys from a comma-separated environment variable. */
export function keysFrom(value: string | undefined): string[] {
  return (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
