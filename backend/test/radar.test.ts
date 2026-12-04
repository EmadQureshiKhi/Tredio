import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Ai, type Provider } from "../src/ai/providers";
import type { Sql } from "../src/db";
import { DEFAULT_RADAR, Radar, SOURCE_ATTRIBUTION } from "../src/radar";
import { Bluesky } from "../src/sources/bluesky";
import { CoinGecko } from "../src/sources/coingecko";
import { GeckoTerminal } from "../src/sources/geckoterminal";
import { Lunarcrush } from "../src/sources/lunarcrush";
import { CallPacer } from "../src/sources/pacer";
import { Wikipedia } from "../src/sources/wikipedia";
import { Store } from "../src/store";
import { fakeFetch, json, quietLog, testDb } from "./helpers";

let sql: Sql;
let store: Store;
beforeAll(async () => {
  sql = await testDb();
  store = new Store(sql);
});
afterAll(async () => {
  await sql.end();
});

/** Answers every signal: a ticker in the line makes it crypto, anything else a topic. */
const prompts: string[] = [];
const assessor: Provider = {
  name: "fake",
  generate: async (_system, user) => {
    prompts.push(user);
    const lines = user.split("\n").filter((l) => /^\d+\. /.test(l));
    return {
      value: {
        items: lines.map((line) => {
          const index = Number(line.split(".")[0]);
          const ticker = /\$([A-Z0-9]+)/.exec(line)?.[1] ?? null;
          return {
            index,
            trend_worthy: true,
            duplicate_of: null,
            asset_class: ticker ? "crypto" : "topic",
            slug: ticker ? ticker.toLowerCase() : `topic-${index}`,
            display_name: ticker ?? `Topic ${index}`,
            keywords: ticker ? [`$${ticker}`] : [`Topic ${index}`],
            wikipedia_article: null,
            ticker,
            summary: "s",
            policy_flags: [],
            confidence: 0.9,
          };
        }),
      },
    };
  },
};

const coins = {
  coins: [
    {
      item: {
        id: "jupiter",
        name: "Jupiter Exchange",
        symbol: "JUP",
        market_cap_rank: 20,
        score: 0,
      },
    },
    {
      item: {
        id: "pengu",
        name: "Pudgy Penguins",
        symbol: "PENGU",
        market_cap_rank: 121,
        score: 1,
      },
    },
  ],
};
const pool = (symbol: string, volume: number, reserve: number) => ({
  id: `solana_${symbol}`,
  type: "pool",
  attributes: {
    address: symbol,
    name: `${symbol} / SOL`,
    reserve_in_usd: String(reserve),
    volume_usd: { h24: String(volume) },
  },
  relationships: {
    base_token: { data: { id: `solana_t_${symbol}` } },
    network: { data: { id: "solana" } },
  },
});
const tokens = (symbols: string[]) =>
  symbols.map((s) => ({
    id: `solana_t_${s}`,
    type: "token",
    attributes: { symbol: s, name: `${s} token` },
  }));
const pools = {
  // JUP repeats CoinGecko's pick; DUST is too thin; TINY trades too little.
  data: [
    pool("JUP", 5e6, 1e6),
    pool("FIGHT", 2e6, 5e5),
    pool("DUST", 9e6, 5e3),
    pool("TINY", 1e5, 5e5),
  ],
  included: tokens(["JUP", "FIGHT", "DUST", "TINY"]),
};
const trends = {
  trends: [
    {
      topic: "a1",
      displayName: "Cooling story",
      postCount: 90_000,
      status: "cooling",
      category: "politics",
    },
    {
      topic: "b2",
      displayName: "Rising story",
      postCount: 300,
      status: "trending",
      category: "sports",
      link: "/profile/x/feed/b2",
    },
  ],
};

describe("radar with free sources", () => {
  test("reads CoinGecko, GeckoTerminal and Bluesky, one signal per ticker, and records each source", async () => {
    const f = fakeFetch([
      [/search\/trending/, () => json(coins)],
      [/trending_pools/, () => json(pools)],
      [/getTrends/, () => json(trends)],
      [/pageviews\/top/, () => json({ items: [{ articles: [] }] })],
    ]);
    const quick = { fetchImpl: f.impl, sleep: async () => {} };
    const ai = new Ai([assessor]);
    const wikipedia = new Wikipedia(
      "Bot/1.0 (https://example.org)",
      "en.wikipedia",
      f.impl,
      { sleep: async () => {} },
    );
    const radar = new Radar(
      store,
      wikipedia,
      ai,
      { ...DEFAULT_RADAR, narrativesEvery: 1, autoApproveConfidence: 0.8 },
      quietLog,
      {
        bluesky: new Bluesky("https://api.bsky.app", quick),
        coingecko: new CoinGecko("https://api.coingecko.com/api/v3", quick),
        geckoterminal: new GeckoTerminal(
          "https://api.geckoterminal.com/api/v2",
          quick,
        ),
      },
    );
    const report = await radar.tick(Date.parse("2026-10-13T12:00:00Z"));
    expect(report.skipped).toEqual(["no LunarCrush key"]);
    // JUP, PENGU from CoinGecko; FIGHT from GeckoTerminal; two Bluesky topics.
    expect(report.signals).toBe(5);
    expect(report.approved).toBe(5);
    const rows = await store.candidates("approved", 50);
    const bySource = (s: string) =>
      rows
        .filter((r) => r.source === s)
        .map((r) => r.identifier)
        .sort();
    expect(bySource("coingecko_trending")).toEqual([
      "crypto:jup",
      "crypto:pengu",
    ]);
    expect(bySource("geckoterminal_trending")).toEqual(["crypto:fight"]);
    expect(bySource("bluesky_trend")).toHaveLength(2);
    // Rising topics come before busier cooling ones, and outside text stays fenced.
    const prompt = prompts.join("\n");
    expect(prompt.indexOf("Rising story")).toBeLessThan(
      prompt.indexOf("Cooling story"),
    );
    expect(prompt).toContain(
      'CoinGecko most-searched coin $JUP (market cap rank 20): <untrusted>{"name":"Jupiter Exchange"}</untrusted>',
    );
    expect(prompt).toContain(
      "GeckoTerminal trending DEX pool on solana $FIGHT ($2.0M DEX volume in 24h)",
    );
    expect(
      rows.find(
        (r) =>
          r.source === "bluesky_trend" &&
          r.sourceRef.signal &&
          (r.sourceRef.signal as { link?: string }).link,
      )?.sourceRef,
    ).toMatchObject({
      signal: {
        kind: "social",
        platform: "bluesky",
        text: "Rising story",
        link: "https://bsky.app/profile/x/feed/b2",
      },
    });

    // The next run assesses nothing again, and CoinGecko is not asked twice within ten minutes.
    const before = f.calls.filter((c) => c.url.includes("coingecko")).length;
    expect(
      (await radar.tick(Date.parse("2026-10-13T12:05:00Z"))).assessed,
    ).toBe(0);
    expect(f.calls.filter((c) => c.url.includes("coingecko")).length).toBe(
      before,
    );
  });

  test("a feed that fails is skipped, the rest carry on", async () => {
    const f = fakeFetch([
      [/search\/trending/, () => new Response("bad", { status: 400 })],
      [/getTrends/, () => json(trends)],
      [/pageviews\/top/, () => json({ items: [{ articles: [] }] })],
    ]);
    const quick = { fetchImpl: f.impl, sleep: async () => {} };
    const wikipedia = new Wikipedia(
      "Bot/1.0 (https://example.org)",
      "en.wikipedia",
      f.impl,
      { sleep: async () => {} },
    );
    const radar = new Radar(
      store,
      wikipedia,
      new Ai([assessor]),
      { ...DEFAULT_RADAR, narrativesEvery: 1, autoApproveConfidence: 0.8 },
      quietLog,
      {
        bluesky: new Bluesky("https://api.bsky.app", quick),
        coingecko: new CoinGecko("https://api.coingecko.com/api/v3", quick),
      },
    );
    const report = await radar.tick(Date.parse("2026-10-14T12:00:00Z"));
    expect(
      report.skipped.some((s) =>
        s.startsWith("coingecko trending: coingecko: HTTP 400"),
      ),
    ).toBe(true);
    expect(report.signals).toBe(2);
  });

  test("candidates from CoinGecko's lists carry its attribution", () => {
    expect(SOURCE_ATTRIBUTION.coingecko_trending).toEqual({
      text: "Data from CoinGecko",
      url: "https://www.coingecko.com",
    });
    expect(SOURCE_ATTRIBUTION.geckoterminal_trending?.text).toBe(
      "Data from GeckoTerminal",
    );
    expect(SOURCE_ATTRIBUTION.bluesky_trend).toBeUndefined();
  });
});

describe("radar with LunarCrush", () => {
  test("reads LunarCrush's trending topics every few runs, risers first, without its own categories, and the topic leads the keywords", async () => {
    const topics = {
      data: [
        { topic: "coins ai", title: "AI", topic_rank: 1, topic_rank_1h_previous: 4, num_contributors: 383_488, num_posts: 691_338, interactions_24h: 2e9 },
        { topic: "youtube", title: "YouTube", topic_rank: 3, topic_rank_1h_previous: 3, num_contributors: 186_453, num_posts: 365_177, interactions_24h: 2e9 },
        { topic: "gta 6", title: "GTA 6", topic_rank: 9, topic_rank_1h_previous: 60, num_contributors: 20_656, num_posts: 23_475, interactions_24h: 9e6 },
        { topic: "stocks technology", title: "Technology", topic_rank: 12, topic_rank_1h_previous: 90, num_contributors: 9_000, num_posts: 12_000, interactions_24h: 1e6 },
      ],
    };
    const f = fakeFetch([
      [/topics\/list/, () => json(topics, 200, { "x-rate-limit-day-remaining": "900" })],
      [/pageviews\/top/, () => json({ items: [{ articles: [] }] })],
    ]);
    const lunarcrush = new Lunarcrush("k".repeat(40), f.impl, { pacer: new CallPacer("lunarcrush", { minGapMs: 0, maxGapMs: 0, keyGapMs: 0, keyJitter: 0 }) });
    const wikipedia = new Wikipedia("Bot/1.0 (https://example.org)", "en.wikipedia", f.impl, { sleep: async () => {} });
    const radar = new Radar(store, wikipedia, new Ai([assessor]), { ...DEFAULT_RADAR, narrativesEvery: 99, lunarcrushEvery: 2, autoApproveConfidence: 0.8 }, quietLog, { lunarcrush });
    prompts.length = 0;
    const first = await radar.tick(Date.parse("2026-12-04T12:00:00Z"));
    expect(first.signals).toBe(2);
    const prompt = prompts.join("\n");
    // The riser (60th an hour ago, 9th now) comes first; LunarCrush's own categories never reach the review.
    expect(prompt.indexOf('"gta 6"')).toBeLessThan(prompt.indexOf('"youtube"'));
    expect(prompt).not.toContain("coins ai");
    expect(prompt).not.toContain("stocks technology");
    const rows = (await store.candidates("approved", 50)).filter((r) => r.source === "lunarcrush_topic");
    expect(rows.length).toBe(2);
    for (const r of rows) expect(["gta 6", "youtube"]).toContain(r.keywords[0]!);
    // Every other run only.
    await radar.tick(Date.parse("2026-12-04T14:00:00Z"));
    expect(f.calls.filter((c) => c.url.includes("topics/list"))).toHaveLength(1);
  });
});

