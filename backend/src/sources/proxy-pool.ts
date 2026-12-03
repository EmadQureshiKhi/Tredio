import type { Sql } from "../db";
import { proxyHost } from "./elfa-proxies";
import type { Fetch, FetchInit } from "./http";
import { RouteHealth, type RouteRest, routeFailure } from "./route-health";

/**
 * The keyless sources' fallback through the proxy routes (every ELFA_PROXIES entry, paired with a
 * key or not). A request goes directly first; when a listed keyless host refuses it (403, 429), fails
 * (5xx) or does not answer (a network error or a timeout), it is sent once more through a route,
 * with a timeout of its own. Never the first attempt, and never any other host
 * (KEYLESS_FALLBACK_HOSTS is the whole list). GDELT paces itself, so it takes the routes as lanes
 * instead (lanes()).
 *
 * The routes are paid by the byte, so each source has a monthly byte budget: GDELT a configurable
 * share of the total, the others the rest by FALLBACK_WEIGHTS. A budget is spent evenly over the
 * month (FALLBACK_PACE_SLACK_DAYS ahead of an even pace at most), so it never runs out in the first
 * days. Usage is kept per UTC month and source in Postgres (proxy_usage), loaded at start and
 * written in small batches, so a restart keeps the count. A route that cannot be reached, times out
 * or refuses its credentials rests (route-health.ts) and the next one takes the request.
 */

export type FallbackSource = "gdelt" | "bluesky" | "wikipedia" | "hn" | "coingecko";
export const FALLBACK_SOURCES: readonly FallbackSource[] = ["gdelt", "bluesky", "wikipedia", "hn", "coingecko"];

/** The only hosts a fallback may reach, and whose budget each one spends. */
export const FALLBACK_SOURCE_OF_HOST: ReadonlyMap<string, FallbackSource> = new Map([
  ["api.gdeltproject.org", "gdelt"],
  ["api.bsky.app", "bluesky"],
  ["wikimedia.org", "wikipedia"],
  ["en.wikipedia.org", "wikipedia"],
  ["hn.algolia.com", "hn"],
  ["api.coingecko.com", "coingecko"],
  ["api.geckoterminal.com", "coingecko"],
]);
export const KEYLESS_FALLBACK_HOSTS: ReadonlySet<string> = new Set(FALLBACK_SOURCE_OF_HOST.keys());

/** Statuses that say "not from this IP right now" or "not right now"; a 5xx also takes the fallback. */
const REFUSALS: ReadonlySet<number> = new Set([403, 429]);
export const DEFAULT_FALLBACK_BYTES_PER_MONTH = 300 * 1024 * 1024;
export const DEFAULT_GDELT_SHARE = 0.5;
/**
 * How the budget left after GDELT's share is split. Wikipedia's per-article reads and Bluesky's
 * searches are many and small, Hacker News' too; CoinGecko and GeckoTerminal answer the radar every
 * two hours with larger lists.
 */
export const FALLBACK_WEIGHTS: Readonly<Record<Exclude<FallbackSource, "gdelt">, number>> = { wikipedia: 0.3, bluesky: 0.3, hn: 0.25, coingecko: 0.15 };
/** Headers both ways and the CONNECT tunnel's TLS handshake, counted generously. */
export const OVERHEAD_BYTES_PER_REQUEST = 8 * 1024;
/** A request through a route gets this long, whatever was left of the caller's own timeout. */
export const FALLBACK_TIMEOUT_MS = 20_000;
/** A source may run this many days ahead of an even pace through its month's budget. */
export const FALLBACK_PACE_SLACK_DAYS = 2;
/** Usage is written to the database this long after it changes, in one batch. */
export const FALLBACK_FLUSH_MS = 10_000;

const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/** Each source's monthly byte budget from the total and GDELT's share of it. */
export function fallbackBudgets(capBytes: number, gdeltShare = DEFAULT_GDELT_SHARE): Record<FallbackSource, number> {
  const gdelt = Math.floor(capBytes * Math.min(1, Math.max(0, gdeltShare)));
  const rest = capBytes - gdelt;
  const total = Object.values(FALLBACK_WEIGHTS).reduce((a, w) => a + w, 0);
  const share = (w: number) => Math.floor((rest * w) / total);
  return { gdelt, bluesky: share(FALLBACK_WEIGHTS.bluesky), wikipedia: share(FALLBACK_WEIGHTS.wikipedia), hn: share(FALLBACK_WEIGHTS.hn), coingecko: share(FALLBACK_WEIGHTS.coingecko) };
}

/** The share of a month's budget a source may have spent by `ms`: an even pace plus the slack days. */
export function pacedShare(ms: number, slackDays = FALLBACK_PACE_SLACK_DAYS): number {
  const d = new Date(ms);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const days = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - start) / 86_400_000;
  return Math.min(1, ((ms - start) / 86_400_000 + slackDays) / days);
}

export interface SourceUsage {
  source: FallbackSource;
  bytes: number;
  requests: number;
  /** The month's budget. */
  capBytes: number;
  /** What the pace lets the source have spent by now. */
  allowedBytes: number;
}

/** This month's fallback traffic: the totals, and each source against its own budget. */
export interface FallbackStats {
  month: string;
  bytes: number;
  capBytes: number;
  requests: number;
  sources: SourceUsage[];
}

export interface UsageRow {
  month: string;
  source: FallbackSource;
  bytes: number;
  requests: number;
}

/** Where the month's usage is kept across restarts. */
export interface FallbackUsageStore {
  load(month: string): Promise<UsageRow[]>;
  /** Adds each row's bytes and requests to what is stored. */
  add(rows: readonly UsageRow[]): Promise<void>;
}

/** The usage store on the backend's database (schema 010_proxy_usage.sql). */
export function pgFallbackUsage(sql: Sql): FallbackUsageStore {
  return {
    async load(month) {
      const rows = await sql<Array<{ source: string; bytes: string; requests: number }>>`SELECT source, bytes::text AS bytes, requests FROM proxy_usage WHERE month = ${month}`;
      return rows.filter((r) => (FALLBACK_SOURCES as readonly string[]).includes(r.source)).map((r) => ({ month, source: r.source as FallbackSource, bytes: Number(r.bytes), requests: r.requests }));
    },
    async add(rows) {
      if (rows.length === 0) return;
      const values = rows.map((r) => ({ month: r.month, source: r.source, bytes: Math.round(r.bytes), requests: r.requests }));
      await sql`
        INSERT INTO proxy_usage ${sql(values, "month", "source", "bytes", "requests")}
        ON CONFLICT (month, source) DO UPDATE SET bytes = proxy_usage.bytes + EXCLUDED.bytes, requests = proxy_usage.requests + EXCLUDED.requests, updated_at = now()`;
    },
  };
}

export interface ProxyFallbackOptions {
  /** The month's total, split per source by fallbackBudgets. */
  capBytes?: number;
  /** GDELT's share of the total. */
  gdeltShare?: number;
  /** Routes whose Elfa key has a request in flight. */
  busy?: () => ReadonlySet<string>;
  /** Shared with Elfa; a fresh one when absent. */
  health?: RouteHealth;
  /** Keeps the month's usage across restarts; in memory only when absent. */
  store?: FallbackUsageStore | null;
  timeoutMs?: number;
  flushMs?: number;
  /** A batch that could not be written (it is kept and tried again). */
  onError?: (e: Error) => void;
  now?: () => number;
}

/** The caller aborted on purpose, not by its own timeout (AbortSignal.timeout's reason is a TimeoutError): no fallback then. */
const cancelled = (signal: AbortSignal | null | undefined) => !!signal?.aborted && (signal.reason as { name?: unknown } | undefined)?.name !== "TimeoutError";
const scrubRoute = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\/\/[^\s/@]+@/g, "//***@").slice(0, 120);

export class ProxyFallback {
  private month = "";
  private used = new Map<FallbackSource, { bytes: number; requests: number }>();
  private pending = new Map<string, UsageRow>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private next = 0;
  private readonly budgets: Record<FallbackSource, number>;
  private readonly health: RouteHealth;

  constructor(
    private readonly proxies: readonly string[],
    private readonly opts: ProxyFallbackOptions = {},
  ) {
    this.budgets = fallbackBudgets(opts.capBytes ?? DEFAULT_FALLBACK_BYTES_PER_MONTH, opts.gdeltShare ?? DEFAULT_GDELT_SHARE);
    this.health = opts.health ?? new RouteHealth(opts.now);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Each source's monthly budget. */
  get budget(): Readonly<Record<FallbackSource, number>> {
    return this.budgets;
  }

  get stats(): FallbackStats {
    this.roll();
    const share = pacedShare(this.now());
    const sources = FALLBACK_SOURCES.map((source): SourceUsage => {
      const u = this.usage(source);
      return { source, bytes: u.bytes, requests: u.requests, capBytes: this.budgets[source], allowedBytes: Math.floor(this.budgets[source] * share) };
    });
    const sum = (f: (s: SourceUsage) => number) => sources.reduce((a, s) => a + f(s), 0);
    return { month: this.month, bytes: sum((s) => s.bytes), capBytes: sum((s) => s.capBytes), requests: sum((s) => s.requests), sources };
  }

  /** This pool's routes resting after a failure, by host, leaving out `except` (routes another view reports already). */
  restingRoutes(except: ReadonlySet<string> = new Set()): RouteRest[] {
    const shown = new Set(this.proxies.filter((p) => !except.has(p)).map(proxyHost));
    return this.health.resting().filter((r) => shown.has(r.route));
  }

  /** Reads this month's usage from the store; call once at start, before the first request. */
  async load(): Promise<void> {
    if (!this.opts.store) return;
    this.roll();
    const month = this.month;
    const rows = await this.opts.store.load(month);
    if (this.month !== month) return;
    for (const r of rows) {
      const u = this.usage(r.source);
      u.bytes += r.bytes;
      u.requests += r.requests;
    }
  }

  /** Writes the usage not yet stored. A failed batch is kept for the next flush. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const store = this.opts.store;
    if (!store || this.pending.size === 0) return;
    const rows = [...this.pending.values()];
    this.pending = new Map();
    try {
      await store.add(rows);
    } catch (e) {
      for (const r of rows) this.pend(r.month, r.source, r.bytes, r.requests);
      throw e;
    }
  }

  /**
   * A Fetch that calls directly and, when a listed keyless host refuses (403, 429), fails (5xx) or
   * does not answer, once more through a route. When no route may take it, or the route itself
   * fails, the caller gets the direct answer or error as it was.
   */
  wrap(fetchImpl: Fetch): Fetch {
    return async (url, init) => {
      const { proxy: _never, ...direct } = (init ?? {}) as FetchInit;
      let res: Response | null = null;
      let error: unknown = null;
      try {
        res = await fetchImpl(url, direct);
      } catch (e) {
        error = e;
      }
      const source = FALLBACK_SOURCE_OF_HOST.get(new URL(url).hostname);
      const failed = res === null ? !cancelled(direct.signal) : REFUSALS.has(res.status) || res.status >= 500;
      const proxy = source && failed ? this.pick(source) : null;
      if (!proxy) {
        if (res) return res;
        throw error;
      }
      // The caller's signal may have run out on the direct attempt: the route gets a timeout of its own.
      const { signal: _spent, ...plain } = direct;
      const via = await this.send(fetchImpl, url, { ...plain, signal: AbortSignal.timeout(this.opts.timeoutMs ?? FALLBACK_TIMEOUT_MS) }, proxy).catch((e: Error) => e);
      if (via instanceof Error || via.failed) {
        if (res) return res;
        const why = via instanceof Error ? via.message : `proxy fallback via ${proxyHost(proxy)} answered ${via.res.status}`;
        throw new Error(`${error instanceof Error ? error.message : String(error)} (${why})`);
      }
      await res?.body?.cancel().catch(() => {});
      return via.res;
    };
  }

  /**
   * Lanes for a client that paces itself (GDELT): one per route, ready while its source's budget
   * has room at the month's pace, the route is not resting, and its Elfa key is idle.
   */
  lanes(fetchImpl: Fetch, source: FallbackSource = "gdelt"): Array<{ id: string; fetch: Fetch; ready: () => boolean }> {
    return this.proxies.map((proxy, i) => ({
      id: `fallback-${i + 1}`,
      fetch: async (url: string, init?: FetchInit) => {
        const { proxy: _never, ...plain } = (init ?? {}) as FetchInit;
        return (await this.send(fetchImpl, url, plain, proxy)).res;
      },
      ready: () => this.fits(source) && this.health.ready(proxy) && !(this.opts.busy?.().has(proxy) ?? false),
    }));
  }

  private roll(): void {
    const m = monthOf(this.now());
    if (this.month !== m) {
      this.month = m;
      this.used = new Map();
    }
  }

  private usage(source: FallbackSource): { bytes: number; requests: number } {
    let u = this.used.get(source);
    if (!u) {
      u = { bytes: 0, requests: 0 };
      this.used.set(source, u);
    }
    return u;
  }

  /** Whether the source's next request fits what its budget allows by now. */
  private fits(source: FallbackSource): boolean {
    this.roll();
    if (this.proxies.length === 0) return false;
    const u = this.usage(source);
    // The next request is assumed as large as the source's average so far, so the budget holds with room to spare.
    const next = Math.max(OVERHEAD_BYTES_PER_REQUEST, u.requests > 0 ? u.bytes / u.requests : 0);
    return u.bytes + next <= this.budgets[source] * pacedShare(this.now());
  }

  /** The next route that is not resting, idle ones first, or null when there is none or the source's budget is spent. */
  private pick(source: FallbackSource): string | null {
    if (!this.fits(source)) return null;
    const busy = this.opts.busy?.() ?? new Set<string>();
    const order = this.proxies.map((_, i) => this.proxies[(this.next + i) % this.proxies.length]!).filter((p) => this.health.ready(p));
    if (order.length === 0) return null;
    const pick = order.find((p) => !busy.has(p)) ?? order[0]!;
    this.next = (this.proxies.indexOf(pick) + 1) % this.proxies.length;
    return pick;
  }

  private book(source: FallbackSource, bytes: number, requests: number): void {
    this.roll();
    const u = this.usage(source);
    u.bytes += bytes;
    u.requests += requests;
    if (!this.opts.store) return;
    this.pend(this.month, source, bytes, requests);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush().catch((e: Error) => this.opts.onError?.(e));
      }, this.opts.flushMs ?? FALLBACK_FLUSH_MS);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  private pend(month: string, source: FallbackSource, bytes: number, requests: number): void {
    const k = `${month}|${source}`;
    const p = this.pending.get(k) ?? { month, source, bytes: 0, requests: 0 };
    p.bytes += bytes;
    p.requests += requests;
    this.pending.set(k, p);
  }

  /**
   * One request through `proxy`, booked to its host's source. The answer comes back with its body
   * read (and decoded), and `failed` when it is the route's own refusal; a route that refused or
   * did not answer rests.
   */
  private async send(fetchImpl: Fetch, url: string, init: RequestInit, proxy: string): Promise<{ res: Response; failed: boolean }> {
    const source = FALLBACK_SOURCE_OF_HOST.get(new URL(url).hostname);
    if (!source) throw new Error(`proxy fallback: ${new URL(url).hostname} is not a keyless source`);
    this.book(source, OVERHEAD_BYTES_PER_REQUEST + url.length + (typeof init.body === "string" ? init.body.length : 0), 1);
    let res: Response;
    let body: ArrayBuffer;
    try {
      res = await fetchImpl(url, { ...init, proxy });
      body = await res.arrayBuffer();
    } catch (e) {
      if (!cancelled(init.signal)) this.health.fail(proxy, "down");
      // The route's own failure must not quote its credentials.
      throw new Error(`proxy fallback via ${proxyHost(proxy)} failed: ${scrubRoute(e)}`);
    }
    // The wire size when the answer says it (compressed), else the decoded body.
    const wire = Number(res.headers.get("content-length"));
    this.book(source, Number.isFinite(wire) && wire > 0 ? Math.min(wire, body.byteLength) : body.byteLength, 0);
    const failure = routeFailure(res.status, body.byteLength === 0);
    if (failure) this.health.fail(proxy, failure);
    else this.health.ok(proxy);
    // The body is already decoded: drop the headers that described the encoded one.
    const headers = new Headers(res.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return { res: new Response(body, { status: res.status, statusText: res.statusText, headers }), failed: failure !== null };
  }
}
