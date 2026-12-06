import { ResponseTooLarge, UpstreamHttpError } from "@tredio/sdk";
import { type Context, Hono } from "hono";
import type { Log } from "../log";
import { clientIp } from "./rate-limit";
import { base58Decode } from "./solana-auth";

/**
 * POST /v1/rpc: a read-only Solana JSON-RPC relay, so anyone can run `pnpm judge`, `pnpm verify`,
 * `pnpm audit:index` and `pnpm claims` quickly without an RPC key of their own. It forwards an
 * allowlist of read methods (those the scripts, the SDK and the app call) through the API's own
 * Helius keys, never Solana's public endpoint, and answers each response's text exactly as the
 * endpoint sent it: it carries bytes, and the scripts check every signature and hash themselves.
 *
 * It sends nothing: no sendTransaction, simulateTransaction or airdrop, and getProgramAccounts only
 * over Tredio's own programs with a discriminator filter. Requests and answers are capped in size,
 * batches in length, upstream calls in time and in number at once, and use is counted in units
 * (getProgramAccounts 10, anything else 1) per client address (TRUSTED_PROXY_HOPS, as every limit)
 * a minute and a day, and overall a second and a day (RPC_RELAY_UNITS_PER_DAY).
 *
 * Errors the relay makes itself carry `data.relay` (why), so a client can read that request from
 * another endpoint: the SDK's pool does so, and also when the relay is off (503), over its limits
 * (429) or unreachable. Upstream addresses carry keys, so neither answers nor logs name them, and
 * an upstream error's own text never leaves this file.
 */

export const RELAY_LIMITS = {
  /** A request's body. */
  maxBodyBytes: 64 * 1024,
  /** Requests in one batch. */
  maxBatch: 50,
  /** One answer (the tredio program's data account, the largest read, is about 1.4 MB). */
  maxResponseBytes: 4 * 1024 * 1024,
  /** A batch's answers together. */
  maxBatchResponseBytes: 8 * 1024 * 1024,
  /** One upstream call. */
  timeoutMs: 20_000,
  /** How long a request may wait for an upstream key's budget before the relay declines it. */
  maxWaitMs: 5_000,
  /** Upstream calls at once, over every client. */
  maxInFlight: 32,
  /**
   * Units per client address. Measured on 2026-12-06: pnpm judge's network checks use about 320 (verify
   * 220, the hour's audit 90), a 24-hour audit about 450, up to 600 in its busiest minute. A day's 3,000
   * covers about nine judge runs, so it takes 17 addresses, not 3, to use up the relay's day for everyone
   * (independent review, round 8); past it the checks read Solana's public endpoint.
   */
  perIpPerMinute: 1_200,
  perIpPerDay: 3_000,
  /** Units overall a second (the bucket holds two seconds' worth); a day's comes from the config. */
  perSecond: 30,
} as const;

/** Read methods the relay carries, with what each costs in units and how its parameters are checked. */
const METHODS: Record<string, { units: number; check?: (params: unknown[], programs: ReadonlySet<string>) => string | null }> = {
  getAccountInfo: { units: 1 },
  getMultipleAccounts: { units: 1, check: (p) => (Array.isArray(p[0]) && p[0].length <= 100 ? null : "at most 100 addresses") },
  getProgramAccounts: { units: 10, check: (p, programs) => programScan(p, programs) },
  getBalance: { units: 1 },
  getTokenAccountBalance: { units: 1 },
  getSignaturesForAddress: { units: 1, check: (p) => (limitOf(p[1]) <= 1000 ? null : "a limit of at most 1000") },
  getSignatureStatuses: { units: 1, check: (p) => (Array.isArray(p[0]) && p[0].length <= 256 ? null : "at most 256 signatures") },
  getTransaction: { units: 1 },
  getSlot: { units: 1 },
  getBlockHeight: { units: 1 },
  getLatestBlockhash: { units: 1 },
  getMinimumBalanceForRentExemption: { units: 1 },
};
export const RELAY_METHODS = Object.keys(METHODS);

const limitOf = (config: unknown) => {
  const l = (config as { limit?: unknown } | undefined)?.limit;
  return l === undefined ? 1000 : typeof l === "number" ? l : Number.POSITIVE_INFINITY;
};

/** The bytes of a memcmp filter (base58 unless it names base64), or null when they do not decode. */
function memcmpBytes(m: { bytes?: unknown; encoding?: unknown }): Uint8Array | null {
  if (typeof m.bytes !== "string") return null;
  try {
    return m.encoding === "base64" ? Uint8Array.from(Buffer.from(m.bytes, "base64")) : base58Decode(m.bytes);
  } catch {
    return null;
  }
}

/** A getProgramAccounts call is carried only over one of Tredio's programs, narrowed to one account type (a memcmp at offset 0 of a whole 8-byte discriminator). */
function programScan(p: unknown[], programs: ReadonlySet<string>): string | null {
  if (typeof p[0] !== "string" || !programs.has(p[0])) return "only Tredio's programs";
  const filters = (p[1] as { filters?: unknown } | undefined)?.filters;
  if (!Array.isArray(filters) || filters.length === 0 || filters.length > 4) return "filters, with a memcmp at offset 0";
  const discriminator = filters.some((f) => {
    const m = (f as { memcmp?: { offset?: unknown; bytes?: unknown; encoding?: unknown } } | null)?.memcmp;
    return !!m && (m.offset === 0 || m.offset === "0") && (memcmpBytes(m)?.length ?? 0) >= 8;
  });
  return discriminator ? null : "filters, with a memcmp at offset 0";
}

export interface RpcRelayDeps {
  /** Forwards one request's JSON text through the API's own keys (the SDK pool's `forward`); null turns the relay off. */
  forward: ((request: { method: string; body: string }, o: { maxBytes: number; timeoutMs: number; maxWaitMs: number }) => Promise<string>) | null;
  /** Tredio's program ids: the only programs getProgramAccounts may scan. */
  programs: readonly string[];
  /** Units a day over every client; 0 turns the relay off. */
  unitsPerDay: number;
  trustedProxyHops: number;
  log: Log;
  now?: () => number;
  /** Tests: other limits. */
  limits?: Partial<Record<keyof typeof RELAY_LIMITS, number>>;
}

type Id = string | number | null;
interface Valid {
  id: Id;
  method: string;
  body: string;
  units: number;
}
type Checked = { ok: true; request: Valid } | { ok: false; answer: object };

const JSONRPC = "2.0";
const failure = (id: Id, code: number, message: string, relay: string, extra: Record<string, unknown> = {}) => ({ jsonrpc: JSONRPC, id, error: { code, message, data: { relay, ...extra } } });
/** Codes: JSON-RPC's own for malformed requests and methods it does not carry, and one of the server range for the relay's state. */
const CODE = { parse: -32700, invalid: -32600, method: -32601, params: -32602, relay: -32050 } as const;

/** Units per key in fixed windows (aligned to the window's length, so a day's is the UTC day). */
class Windows {
  private readonly used = new Map<string, { start: number; units: number }>();
  constructor(
    private readonly windowMs: number,
    private readonly limit: number,
  ) {}
  private current(key: string, t: number): { start: number; units: number } {
    const w = this.used.get(key);
    return w && t - w.start < this.windowMs ? w : { start: Math.floor(t / this.windowMs) * this.windowMs, units: 0 };
  }
  /** Seconds until `units` more fit for `key`, or 0 when they fit now. */
  wait(key: string, units: number, t: number): number {
    const w = this.current(key, t);
    return w.units + units > this.limit ? Math.max(1, Math.ceil((w.start + this.windowMs - t) / 1000)) : 0;
  }
  add(key: string, units: number, t: number): void {
    if (this.used.size > 10_000) for (const [k, v] of this.used) if (t - v.start >= this.windowMs) this.used.delete(k);
    const w = this.current(key, t);
    this.used.set(key, { start: w.start, units: w.units + units });
  }
}

export function rpcRelayRoutes(d: RpcRelayDeps): Hono {
  const app = new Hono();
  const now = d.now ?? Date.now;
  const L = { ...RELAY_LIMITS, ...d.limits };
  const programs = new Set(d.programs);
  const perMinute = new Windows(60_000, L.perIpPerMinute);
  const perIpDay = new Windows(86_400_000, L.perIpPerDay);
  const perDay = new Windows(86_400_000, d.unitsPerDay);
  // Overall, a token bucket: bursts of two seconds' worth, refilled at `perSecond`.
  let tokens: number = L.perSecond * 2;
  let refilledAt = now();
  let inFlight = 0;

  const check = (raw: unknown): Checked => {
    const r = raw as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown } | null;
    const id: Id = r && (typeof r.id === "string" || typeof r.id === "number") ? r.id : null;
    if (!r || typeof r !== "object" || Array.isArray(r) || r.jsonrpc !== JSONRPC || typeof r.method !== "string" || id === null) {
      return { ok: false, answer: failure(id, CODE.invalid, "a JSON-RPC 2.0 request with an id and a method", "invalid") };
    }
    // Own keys only: an inherited name (constructor, toString, __proto__) is no method, and its missing units would make every limit NaN.
    const m = Object.hasOwn(METHODS, r.method) ? METHODS[r.method] : undefined;
    if (!m || !Number.isFinite(m.units) || m.units <= 0) return { ok: false, answer: failure(id, CODE.method, `the relay carries only these read methods: ${RELAY_METHODS.join(", ")}; read ${r.method.slice(0, 60)} from another endpoint`, "method") };
    if (r.params !== undefined && !Array.isArray(r.params)) return { ok: false, answer: failure(id, CODE.params, "params must be an array", "params") };
    const params = (r.params as unknown[] | undefined) ?? [];
    const refused = m.check?.(params, programs) ?? null;
    if (refused) return { ok: false, answer: failure(id, CODE.params, `${r.method} through the relay takes ${refused}`, "params") };
    return { ok: true, request: { id, method: r.method, body: JSON.stringify({ jsonrpc: JSONRPC, id, method: r.method, params }), units: m.units } };
  };

  /** Seconds to wait when `units` more would pass a limit for `ip`, or 0 once they are counted against every limit (nothing is counted for a refusal). */
  const admit = (ip: string, units: number): { wait: number; limit: string } => {
    const t = now();
    tokens = Math.min(L.perSecond * 2, tokens + ((t - refilledAt) / 1000) * L.perSecond);
    refilledAt = t;
    const waits: Array<[number, string]> = [
      [tokens < units ? 1 : 0, "overall per second"],
      [perDay.wait("all", units, t), "overall per day"],
      [perIpDay.wait(ip, units, t), "per address per day"],
      [perMinute.wait(ip, units, t), "per address per minute"],
    ];
    const over = waits.filter(([w]) => w > 0).sort((a, b) => b[0] - a[0])[0];
    if (over) return { wait: over[0], limit: over[1] };
    tokens -= units;
    perDay.add("all", units, t);
    perIpDay.add(ip, units, t);
    perMinute.add(ip, units, t);
    return { wait: 0, limit: "" };
  };

  /** One request upstream: the endpoint's answer text, or the relay's own error for it. */
  const relay = async (r: Valid): Promise<string | object> => {
    if (!d.forward) return failure(r.id, CODE.relay, "the relay is off on this server", "off");
    if (inFlight >= L.maxInFlight) return failure(r.id, CODE.relay, "the relay is busy; read this from another endpoint", "busy");
    inFlight++;
    try {
      const text = await d.forward({ method: r.method, body: r.body }, { maxBytes: L.maxResponseBytes, timeoutMs: L.timeoutMs, maxWaitMs: L.maxWaitMs });
      const trimmed = text.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
        d.log.warn({ method: r.method, kind: "not-json" }, "rpc relay: an upstream answer was not a JSON-RPC response");
        return failure(r.id, CODE.relay, "the relay's upstream did not answer; read this from another endpoint", "upstream");
      }
      return text;
    } catch (e) {
      if (e instanceof ResponseTooLarge) return failure(r.id, CODE.relay, `the answer is over ${L.maxResponseBytes} bytes; read it from another endpoint`, "size");
      // Only the kind of failure is logged: an upstream error's text can carry its address, and the address its key.
      // Every key rate-limited or resting past the short wait is the relay being busy, not an upstream fault.
      const busy = (e instanceof UpstreamHttpError && e.status === 429) || /resting|no RPC endpoint/.test(String((e as Error)?.message));
      const kind = busy ? "busy" : e instanceof UpstreamHttpError ? `http ${e.status}` : (e as Error)?.name === "TimeoutError" ? "timeout" : "network";
      if (kind === "busy") return failure(r.id, CODE.relay, "the relay is busy; read this from another endpoint", "busy");
      d.log.warn({ method: r.method, kind }, "rpc relay: upstream failed");
      return failure(r.id, CODE.relay, "the relay's upstream did not answer; read this from another endpoint", "upstream");
    } finally {
      inFlight--;
    }
  };

  const json = (c: Context, body: string, status: 200 | 413 | 429 | 503 = 200, headers: Record<string, string> = {}) =>
    c.body(body, status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });

  app.post("/rpc", async (c) => {
    const started = now();
    if (!d.forward || d.unitsPerDay <= 0) return json(c, JSON.stringify(failure(null, CODE.relay, "the relay is off on this server", "off")), 503);
    const text = await c.req.text();
    if (Buffer.byteLength(text) > L.maxBodyBytes) return json(c, JSON.stringify(failure(null, CODE.invalid, `a request body of at most ${L.maxBodyBytes} bytes`, "size")), 413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return json(c, JSON.stringify(failure(null, CODE.parse, "the body is not JSON", "parse")));
    }
    const batch = Array.isArray(parsed);
    const items = batch ? (parsed as unknown[]) : [parsed];
    if (items.length === 0) return json(c, JSON.stringify(failure(null, CODE.invalid, "an empty batch", "invalid")));
    if (items.length > L.maxBatch) return json(c, JSON.stringify(failure(null, CODE.invalid, `a batch of at most ${L.maxBatch} requests`, "invalid")));
    const checked = items.map(check);
    // Every request counts at least one unit, so one carrying only refused methods is metered too.
    const units = Math.max(1, checked.reduce((a, x) => a + (x.ok ? x.request.units : 0), 0));
    if (units > L.perSecond * 2) return json(c, JSON.stringify(failure(null, CODE.invalid, `a batch of at most ${L.perSecond * 2} units (getProgramAccounts counts 10); send fewer at once`, "invalid")));
    const { wait, limit } = admit(clientIp(c, d.trustedProxyHops), units);
    if (wait > 0) {
      d.log.info({ limit, units }, "rpc relay: over a limit");
      return json(c, JSON.stringify(failure(null, CODE.relay, `over the relay's limit (${limit}); try again in ${wait} s or read from another endpoint`, "rate", { retryAfter: wait })), 429, { "retry-after": String(wait) });
    }
    let total = 0;
    const answers = await Promise.all(
      checked.map(async (x) => {
        if (!x.ok) return JSON.stringify(x.answer);
        const out = await relay(x.request);
        if (typeof out !== "string") return JSON.stringify(out);
        total += Buffer.byteLength(out);
        return total > L.maxBatchResponseBytes ? JSON.stringify(failure(x.request.id, CODE.relay, `the batch's answers are over ${L.maxBatchResponseBytes} bytes; send fewer at once`, "size")) : out;
      }),
    );
    d.log.debug({ requests: items.length, units, methods: [...new Set(checked.map((x) => (x.ok ? x.request.method : "refused")))], ms: now() - started }, "rpc relay");
    return json(c, batch ? `[${answers.join(",")}]` : answers[0]!);
  });

  return app;
}
