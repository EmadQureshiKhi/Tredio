import { assetClassOf, baseOf, CRYPTO, EQUITY } from "../identifiers";

/**
 * Price context from Phoenix, the perpetuals exchange on Solana mainnet, read from its public API
 * (no key, no wallet). Tredio never trades there: a trend that matches a Phoenix market (a token,
 * a stock, a commodity, a currency pair) shows that market's price next to its attention index, so
 * a trader sees whether attention moved ahead of the price, with it, or against it.
 *
 * Every answer is cached (the market list for an hour, prices for 30 s, candles for 5 min) and
 * shared between concurrent callers; a failed call keeps serving the last good answer for a while.
 */

export const PHOENIX_API = "https://perp-api.phoenix.trade";
export const PHOENIX_SITE = "https://phoenix.trade";

const COMMODITY = 2;
const FX = 3;
const MARKETS_TTL_MS = 3_600_000;
const STATS_TTL_MS = 30_000;
const CANDLES_TTL_MS = 300_000;
/** How long a last good answer still serves after the API stops answering. */
const STALE_OK_MS = 30 * 60_000;
/** After a failure, calls wait this long before asking Phoenix again. */
const RETRY_AFTER_MS = 60_000;
const TIMEOUT_MS = 8_000;

export interface PhoenixMarket {
  symbol: string;
  name: string;
  /** crypto, equities, commodities or other, as Phoenix classes it. */
  assetClass: string | null;
  logo: string | null;
}

export interface MarketQuote extends PhoenixMarket {
  markPrice: number;
  /** The mark price a day ago, and the change since as a fraction (0.012 is 1.2%). */
  prevDayMarkPrice: number | null;
  change24h: number | null;
  /** Funding paid by longs over eight hours, in percent (0.0165 is 0.0165%), and annualized in percent. */
  fundingRate8h: number | null;
  fundingAnnualized: number | null;
  /** Open interest in USD at the mark price, and the day's traded volume in USD. */
  openInterestUsd: number | null;
  volume24hUsd: number | null;
  /** Unix seconds of the quote. */
  at: number;
}

/** An hourly close of the mark price, at the hour's start (unix seconds). */
export interface PriceCandle {
  t: number;
  c: number;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Cached<T> = { at: number; value: T };

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

export class Phoenix {
  private marketsCache: Cached<ReadonlyMap<string, PhoenixMarket>> | null = null;
  private statsCache: Cached<ReadonlyMap<string, MarketQuote>> | null = null;
  private readonly candleCache = new Map<string, Cached<PriceCandle[]>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly failedAt = new Map<string, number>();

  constructor(
    private readonly fetchImpl: Fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly base = PHOENIX_API,
  ) {}

  private async get(path: string): Promise<unknown> {
    const res = await this.fetchImpl(`${this.base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`phoenix ${path.split("?")[0]}: HTTP ${res.status}`);
    return res.json();
  }

  /** The cached value while fresh; otherwise one shared refresh, falling back to the stale value for a while. */
  private async cached<T>(key: string, entry: Cached<T> | null | undefined, ttl: number, load: () => Promise<T>, store: (c: Cached<T>) => void): Promise<T | null> {
    const t = this.now();
    if (entry && t - entry.at < ttl) return entry.value;
    if (t - (this.failedAt.get(key) ?? 0) < RETRY_AFTER_MS) return entry && t - entry.at < STALE_OK_MS ? entry.value : null;
    let run = this.inflight.get(key) as Promise<T> | undefined;
    if (!run) {
      run = load().finally(() => this.inflight.delete(key));
      this.inflight.set(key, run);
    }
    try {
      const value = await run;
      store({ at: this.now(), value });
      this.failedAt.delete(key);
      return value;
    } catch {
      this.failedAt.set(key, this.now());
      return entry && t - entry.at < STALE_OK_MS ? entry.value : null;
    }
  }

  /** Every active Phoenix market by symbol (empty when Phoenix cannot be reached). */
  async markets(): Promise<ReadonlyMap<string, PhoenixMarket>> {
    const v = await this.cached("markets", this.marketsCache, MARKETS_TTL_MS, async () => {
      const rows = (await this.get("/v1/view/exchange/markets")) as unknown;
      if (!Array.isArray(rows)) throw new Error("phoenix markets: not a list");
      const out = new Map<string, PhoenixMarket>();
      for (const r of rows as Array<Record<string, unknown>>) {
        const symbol = str(r.symbol);
        if (!symbol || r.marketStatus !== "active") continue;
        const meta = (r.metadata ?? {}) as Record<string, unknown>;
        out.set(symbol, { symbol, name: str(meta.name) ?? str(r.displayName) ?? symbol, assetClass: str(meta.assetClass), logo: str(meta.logoUri) });
      }
      return out as ReadonlyMap<string, PhoenixMarket>;
    }, (c) => (this.marketsCache = c));
    return v ?? new Map();
  }

  /** The latest price, funding, open interest and volume of a market, or null. */
  async quote(symbol: string): Promise<MarketQuote | null> {
    const markets = await this.markets();
    const market = markets.get(symbol);
    if (!market) return null;
    const stats = await this.cached("stats", this.statsCache, STATS_TTL_MS, async () => {
      const body = (await this.get("/v1/markets/stats/latest")) as { markets?: unknown };
      if (!Array.isArray(body.markets)) throw new Error("phoenix stats: no markets");
      const out = new Map<string, MarketQuote>();
      for (const s of body.markets as Array<Record<string, unknown>>) {
        const sym = str(s.symbol);
        const mark = num(s.mark_price);
        if (!sym || mark === null || mark <= 0) continue;
        const prev = num(s.prev_day_mark_price);
        const oi = num(s.open_interest);
        const atMs = num(s.timestamp_ms);
        out.set(sym, {
          symbol: sym,
          name: sym,
          assetClass: null,
          logo: null,
          markPrice: mark,
          prevDayMarkPrice: prev,
          change24h: prev !== null && prev > 0 ? mark / prev - 1 : null,
          fundingRate8h: num(s.eight_hour_funding_rate),
          fundingAnnualized: num(s.annualized_funding_rate),
          openInterestUsd: oi === null ? null : oi * mark,
          volume24hUsd: num(s.day_volume_usd),
          at: atMs === null ? Math.floor(this.now() / 1000) : Math.floor(atMs / 1000),
        });
      }
      return out as ReadonlyMap<string, MarketQuote>;
    }, (c) => (this.statsCache = c));
    const q = stats?.get(symbol);
    return q ? { ...q, name: market.name, assetClass: market.assetClass, logo: market.logo } : null;
  }

  /** Hourly mark-price closes since `sinceSec` (at most eight days), oldest first; empty when unavailable. */
  async candles(symbol: string, sinceSec: number): Promise<PriceCandle[]> {
    if (!(await this.markets()).has(symbol)) return [];
    const from = Math.max(sinceSec, Math.floor(this.now() / 1000) - 8 * 86_400);
    // Cached per symbol over the widest window asked for; narrower asks filter it.
    const key = `candles:${symbol}`;
    const rows = await this.cached(key, this.candleCache.get(key), CANDLES_TTL_MS, async () => {
      const start = (Math.floor(this.now() / 1000) - 8 * 86_400) * 1000;
      const body = await this.get(`/v1/candles/${encodeURIComponent(symbol)}?timeframe=1h&startTime=${start}&limit=200`);
      if (!Array.isArray(body)) throw new Error("phoenix candles: not a list");
      return (body as Array<Record<string, unknown>>)
        .map((r) => ({ t: Math.floor((num(r.time) ?? 0) / 1000), c: num(r.markClose) ?? num(r.close) ?? 0 }))
        .filter((r) => r.t > 0 && r.c > 0)
        .sort((a, b) => a.t - b.t);
    }, (c) => this.candleCache.set(key, c));
    return (rows ?? []).filter((r) => r.t >= from);
  }
}

/** Commodity and currency trends whose slug is not the Phoenix symbol. */
const ALIASES: Readonly<Record<string, string>> = { oil: "WTIOIL", "crude-oil": "WTIOIL", wti: "WTIOIL", "s-and-p-500": "SPY", sp500: "SPY", nasdaq: "QQQ" };

/**
 * The Phoenix market a trend matches on its own: a crypto or equity ticker (`crypto:sol` is SOL,
 * `crypto:bonk` is kBONK, priced per thousand), a commodity (`commodity:gold`) or a currency pair
 * (`fx:eurusd`). Null for people and topics, which an admin links by hand.
 */
export function autoSymbol(identifier: string, markets: ReadonlyMap<string, PhoenixMarket>): string | null {
  const base = baseOf(identifier);
  const cls = assetClassOf(base);
  if (cls !== CRYPTO && cls !== EQUITY && cls !== COMMODITY && cls !== FX) return null;
  const slug = base.slice(base.indexOf(":") + 1);
  const candidates = [ALIASES[slug], slug.replace(/-/g, "").toUpperCase(), cls === CRYPTO ? `k${slug.toUpperCase()}` : undefined];
  return candidates.find((s): s is string => !!s && markets.has(s)) ?? null;
}

/**
 * Markets a trend's words name, for an admin to pick from: a market whose name (NVIDIA, Tesla, Gold)
 * or ticker (NVDA, $TSLA) appears as a whole word in the trend's name, keywords or summary.
 */
export function suggestSymbols(texts: readonly string[], markets: ReadonlyMap<string, PhoenixMarket>, max = 5): string[] {
  const words = ` ${texts.join(" ").toLowerCase().replace(/[^a-z0-9$]+/g, " ")} `;
  // Tickers count only as written: in capitals or after a $, so OPEN or $NET, never "open" or "net".
  const asWritten = ` ${texts.join(" ").replace(/[^A-Za-z0-9$]+/g, " ")} `;
  const hits: string[] = [];
  for (const m of markets.values()) {
    const name = m.name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const byName = name.length >= 4 && words.includes(` ${name} `);
    const byTicker = m.symbol.length >= 2 && (asWritten.includes(` ${m.symbol} `) || words.includes(` $${m.symbol.toLowerCase()} `));
    if (byName || byTicker) hits.push(m.symbol);
  }
  return hits.slice(0, max);
}
