import { describe, expect, test } from "bun:test";
import { autoSymbol, Phoenix, type PhoenixMarket, suggestSymbols } from "../src/markets/phoenix";
import { fakeFetch, json } from "./helpers";

/**
 * Price context from Phoenix's public API: the market list, latest stats and hourly candles are
 * parsed, cached and shared; an outage serves the last good answer, then nothing; trends match
 * markets by ticker, and an admin gets suggestions from a trend's words.
 */

const NOW = Date.parse("2026-12-03T12:00:00Z");
const market = (symbol: string, name: string, assetClass = "crypto", status = "active") => ({ symbol, marketStatus: status, metadata: { name, assetClass, logoUri: `https://cdn.example/${symbol}.svg` } });
const MARKETS = [market("SOL", "Solana"), market("kBONK", "Bonk"), market("NVDA", "NVIDIA", "equities"), market("GOLD", "Gold", "commodities"), market("WTIOIL", "WTI Crude Oil", "commodities"), market("EURUSD", "Euro", "other"), market("OPEN", "Opendoor", "equities"), market("OLD", "Delisted", "crypto", "closed")];
const STATS = {
  markets: [
    { symbol: "NVDA", timestamp_ms: String(NOW - 5_000), mark_price: 152.09, oracle_price: 152.01, prev_day_mark_price: 154.15, open_interest: 8495.813, day_volume_usd: 449047.11, eight_hour_funding_rate: 0.0165, annualized_funding_rate: 18.1 },
    { symbol: "SOL", timestamp_ms: String(NOW - 5_000), mark_price: 68.97, prev_day_mark_price: 72.55, open_interest: 25864.8, day_volume_usd: 2763254.71, eight_hour_funding_rate: 0.0054, annualized_funding_rate: 5.9 },
    { symbol: "GOLD", mark_price: null },
  ],
};
const candles = [3, 1, 2].map((h) => ({ time: NOW - h * 3_600_000, close: 150 + h, markClose: 151 + h, open: 1, high: 1, low: 1 }));

function phoenix(overrides: Partial<Record<"markets" | "stats" | "candles", () => Response>> = {}) {
  let now = NOW;
  const f = fakeFetch([
    [/\/v1\/view\/exchange\/markets$/, () => overrides.markets?.() ?? json(MARKETS)],
    [/\/v1\/markets\/stats\/latest$/, () => overrides.stats?.() ?? json(STATS)],
    [/\/v1\/candles\/NVDA\?/, () => overrides.candles?.() ?? json(candles)],
  ]);
  const p = new Phoenix(f.impl as never, () => now);
  return { p, calls: f.calls, tick: (ms: number) => (now += ms) };
}

describe("Phoenix", () => {
  test("lists active markets with their names, classes and logos", async () => {
    const { p } = phoenix();
    const m = await p.markets();
    expect([...m.keys()]).toEqual(["SOL", "kBONK", "NVDA", "GOLD", "WTIOIL", "EURUSD", "OPEN"]);
    expect(m.get("NVDA")).toEqual({ symbol: "NVDA", name: "NVIDIA", assetClass: "equities", logo: "https://cdn.example/NVDA.svg" });
  });

  test("a quote carries the mark, the day's change, funding, open interest in USD and volume", async () => {
    const { p } = phoenix();
    const q = (await p.quote("NVDA"))!;
    expect(q.name).toBe("NVIDIA");
    expect(q.markPrice).toBe(152.09);
    expect(q.change24h).toBeCloseTo(152.09 / 154.15 - 1, 10);
    expect(q.openInterestUsd).toBeCloseTo(8495.813 * 152.09, 4);
    expect(q.fundingRate8h).toBe(0.0165);
    expect(q.at).toBe(Math.floor((NOW - 5_000) / 1000));
    expect(await p.quote("GOLD")).toBeNull();
    expect(await p.quote("MISSING")).toBeNull();
  });

  test("answers are cached and shared: one call per list until it expires", async () => {
    const { p, calls, tick } = phoenix();
    await Promise.all([p.quote("NVDA"), p.quote("SOL"), p.quote("NVDA")]);
    expect(calls.filter((c) => c.url.includes("stats")).length).toBe(1);
    expect(calls.filter((c) => c.url.includes("exchange/markets")).length).toBe(1);
    tick(31_000);
    await p.quote("SOL");
    expect(calls.filter((c) => c.url.includes("stats")).length).toBe(2);
    expect(calls.filter((c) => c.url.includes("exchange/markets")).length).toBe(1);
  });

  test("an outage serves the last good answer for a while, waits before asking again, then gives nothing", async () => {
    let down = false;
    const { p, calls, tick } = phoenix({ stats: () => (down ? json({ error: "rate_limited" }, 429) : json(STATS)) });
    expect((await p.quote("NVDA"))?.markPrice).toBe(152.09);
    down = true;
    tick(31_000);
    expect((await p.quote("NVDA"))?.markPrice).toBe(152.09);
    const asked = calls.length;
    tick(10_000);
    expect((await p.quote("NVDA"))?.markPrice).toBe(152.09);
    expect(calls.length).toBe(asked);
    tick(31 * 60_000);
    expect(await p.quote("NVDA")).toBeNull();
  });

  test("hourly mark closes, oldest first, within the asked window", async () => {
    const { p, calls } = phoenix();
    const rows = await p.candles("NVDA", Math.floor(NOW / 1000) - 2.5 * 3600);
    expect(rows).toEqual([
      { t: Math.floor((NOW - 2 * 3_600_000) / 1000), c: 153 },
      { t: Math.floor((NOW - 3_600_000) / 1000), c: 152 },
    ]);
    expect(calls.find((c) => c.url.includes("candles"))!.url).toContain("timeframe=1h");
    expect(await p.candles("MISSING", 0)).toEqual([]);
  });

  test("Phoenix unreachable: no markets, no quote, no error", async () => {
    const { p } = phoenix({ markets: () => new Response("down", { status: 503 }) });
    expect((await p.markets()).size).toBe(0);
    expect(await p.quote("NVDA")).toBeNull();
    expect(await p.candles("NVDA", 0)).toEqual([]);
  });
});

describe("matching trends to markets", () => {
  const markets = new Map<string, PhoenixMarket>(MARKETS.filter((m) => m.marketStatus === "active").map((m) => [m.symbol, { symbol: m.symbol, name: m.metadata.name, assetClass: m.metadata.assetClass, logo: null }]));

  test("tickers, thousand-unit tokens, commodities and currency pairs match on their own", () => {
    expect(autoSymbol("crypto:sol", markets)).toBe("SOL");
    expect(autoSymbol("crypto:sol.2", markets)).toBe("SOL");
    expect(autoSymbol("crypto:bonk", markets)).toBe("kBONK");
    expect(autoSymbol("equity:nvda", markets)).toBe("NVDA");
    expect(autoSymbol("commodity:gold", markets)).toBe("GOLD");
    expect(autoSymbol("commodity:oil", markets)).toBe("WTIOIL");
    expect(autoSymbol("fx:eurusd", markets)).toBe("EURUSD");
    expect(autoSymbol("crypto:doge", markets)).toBeNull();
    expect(autoSymbol("person:jensen-huang", markets)).toBeNull();
    expect(autoSymbol("topic:gold", markets)).toBeNull();
  });

  test("suggestions come from names and written tickers, not from common words", () => {
    expect(suggestSymbols(["Jensen Huang's congressional testimony", "Nvidia", "AI chips"], markets)).toEqual(["NVDA"]);
    expect(suggestSymbols(["Gold hits a record", "$SOL ETF"], markets)).toEqual(["SOL", "GOLD"]);
    expect(suggestSymbols(["Spanish election", "the polls open on Sunday", "net turnout"], markets)).toEqual([]);
    expect(suggestSymbols(["OPEN surges after earnings"], markets)).toEqual(["OPEN"]);
  });
});
