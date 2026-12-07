import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { KeyRing } from "../src/budget";
import type { ChainReader, ChainTrend } from "../src/chain";
import { BLUESKY_AUTHORS_FROM_SEC, BLUESKY_TAG_WORDS_FROM_SEC, SOURCE_MAX_AGE_SEC } from "@tredio/sdk";
import { Collector, type CollectorConfig, GDELT_EMPTY_RETRY_SEC, WIKIPEDIA_POLL_SEC } from "../src/collector";
import { rankQueue } from "../src/queue";
import { applySchema, type Sql } from "../src/db";
import { Bluesky } from "../src/sources/bluesky";
import { Gdelt } from "../src/sources/gdelt";
import { HackerNews } from "../src/sources/hackernews";
import { Lunarcrush } from "../src/sources/lunarcrush";
import { CallPacer } from "../src/sources/pacer";
import { Nansen } from "../src/sources/nansen";
import { Wikipedia } from "../src/sources/wikipedia";
import { type NewCandidate, Store } from "../src/store";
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
beforeEach(async () => {
  await sql`TRUNCATE candidates, trend_meta, measurements, api_usage, rotations, trend_pins RESTART IDENTITY CASCADE`;
});

const NOW = Date.parse("2026-10-10T12:00:00Z");
const trend = (identifier: string, over: Partial<ChainTrend> = {}): ChainTrend => ({
  id: `trend-${identifier}`,
  identifier,
  assetClass: 6,
  status: "Active",
  createdAt: NOW / 1000,
  updatedAt: NOW / 1000,
  statusSince: NOW / 1000,
  index: 40,
  peakIndex: 40,
  number: 1,
  slot: 0,
  surfacer: null,
  reviewRequestHash: null,
  reviewResponseHash: null,
  asset: null,
  ...over,
});
const STALE_RETIRE_SEC = 7200;
const fakeChain = (trends: ChainTrend[]) =>
  ({ trends: async () => trends, lastRunId: async () => 0n, staleRetireWindow: async () => STALE_RETIRE_SEC }) as unknown as ChainReader;
/** Refs as the collector records them, for a topic measured by its slug's words. */
const lunarRef = (slug: string) => ({ topic: slug, from: Math.floor(Date.now() / 1000) - 90_000, to: Math.floor(Date.now() / 1000) - 3_600 });
const blueskyRef = (slug: string) => ({ keywords: [slug], from: Math.floor(Date.now() / 1000) - 87_000, to: Math.floor(Date.now() / 1000) - 600 });

const candidate = (identifier: string, over: Partial<NewCandidate> = {}): NewCandidate => ({
  identifier,
  displayName: identifier,
  assetClass: 6,
  keywords: ["Starlink"],
  article: "Starlink",
  ticker: null,
  summary: null,
  source: "lunarcrush_topic",
  sourceRef: {},
  surfacer: "surfacer-1",
  status: "approved",
  confidence: 0.9,
  ai: {},
  decidedBy: "radar",
  ...over,
});
const cfg: CollectorConfig = {
  lunarcrushRefreshSec: 7200,
  gdeltRefreshSec: 1800,
  // These tests cover how GDELT is read; the method in force leaves it out (see the test that checks no request is made).
  collectGdelt: true,
  nansenRefreshSec: 14_400,
  wikipediaRefreshSec: 21_600,
  maxGdeltPerTick: 2,
  maxWikipediaPerTick: 5,
};

/** LunarCrush's hourly buckets for the window asked, `perHour` creators each, with the account's calls left. */
const lunarSeries = (perHour: (topic: string) => number, remaining: () => number = () => 900, answered?: (topic: string) => string) => (url: string) => {
  const u = new URL(url);
  const topic = decodeURIComponent(u.pathname.split("/")[4] ?? "");
  const start = Number(u.searchParams.get("start"));
  const end = Number(u.searchParams.get("end"));
  const data = [];
  for (let t = start; t <= end; t += 3_600) data.push({ time: t, contributors_created: perHour(topic), posts_created: perHour(topic) });
  return json({ config: { topic: answered?.(topic) ?? topic }, data }, 200, { "x-rate-limit-day-remaining": String(remaining()), "x-rate-limit-day-reset": String(NOW / 1000 + 43_200) });
};
const lunarcrushOf = (f: ReturnType<typeof fakeFetch>, reserve = 100) =>
  new Lunarcrush("k".repeat(40), f.impl, { reserve, now: () => NOW, pacer: new CallPacer("lunarcrush", { minGapMs: 0, maxGapMs: 0, keyGapMs: 0, keyJitter: 0 }, () => NOW) });
/** The window a LunarCrush reading taken at NOW counts: 24 whole hours ending two hours before. */
const LC_TO = Math.floor((NOW / 1000 - 7_200) / 3_600) * 3_600;

function sources() {
  const f = fakeFetch([
    [/lunarcrush/, lunarSeries(() => 10)],
    [/pageviews\/per-article/, () => json({ items: [{ views: 5000 }] })],
    [/gdeltproject/, () => json({ timeline: [{ data: [{ value: 12 }] }] })],
    [/netflow/, () => json({ data: [{ token_symbol: "STRK", net_flow_24h_usd: 250_000 }] })],
  ]);
  const nansenRing = new KeyRing(sql, "nansen", ["n1"], { daily: 10 }, () => new Date(NOW));
  return {
    f,
    deps: {
      lunarcrush: lunarcrushOf(f),
      gdelt: new Gdelt(f.impl, async () => {}),
      nansen: new Nansen(nansenRing, "https://api.nansen.ai", ["all"], f.impl),
      wikipedia: new Wikipedia("Bot/1.0 (https://example.org)", "en.wikipedia", f.impl, { sleep: async () => {} }),
    },
  };
}

describe("Collector", () => {
  test("tracks live trends by base identifier and approved candidates, with the terms their listings bind", async () => {
    await store.insertCandidate(candidate("topic:starlink"));
    // Keywords that do not spell an unreviewed identifier are dropped; with none left, its own words.
    await store.insertCandidate(candidate("topic:starlink-mobile", { keywords: ["Starlink", "Starlink Mobile"] }));
    await store.insertCandidate(candidate("topic:spacex-spectrum", { keywords: ["Starlink"], article: "Starlink" }));
    await store.insertCandidate(candidate("topic:rejected", { status: "rejected" }));
    await store.upsertTrendMeta({ identifier: "topic:openai.2", trendId: "trend-1", displayName: "OpenAI", summary: null, keywords: ["OpenAI"], article: "OpenAI", ticker: null });
    const chain = fakeChain([trend("topic:openai.2"), trend("crypto:strk", { assetClass: 0 }), trend("topic:old", { status: "Retired" })]);
    const tracked = await new Collector(store, chain, sources().deps, cfg, quietLog).tracked();
    const rows = tracked.map((t) => [t.identifier, t.live, t.keywords, t.ticker]);
    expect(rows.slice(0, 2)).toEqual([
      ["topic:openai", true, ["OpenAI"], null],
      ["crypto:strk", true, ["$STRK"], "STRK"],
    ]);
    expect(rows.slice(2).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      ["topic:spacex-spectrum", false, ["spacex spectrum"], null],
      ["topic:starlink", false, ["Starlink"], null],
      ["topic:starlink-mobile", false, ["Starlink Mobile"], null],
    ]);
    expect(tracked.find((t) => t.identifier === "topic:spacex-spectrum")?.article).toBeNull();
  });

  test("a reviewed trend is measured with its review's keywords and article, whatever its metadata says; a missing review measures nothing", async () => {
    const answer = { items: [{ index: 0, asset_class: "topic", slug: "dune-part-three", keywords: ["Dune: Part Three", "Denis Villeneuve"], wikipedia_article: "Dune: Part Three", ticker: null }] };
    const review = { provider: "api.anthropic.com", model: "m", request: '{"model":"m"}', response: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(answer) }] }) };
    const h = await store.saveReview(review);
    // An admin edited the metadata after the review: the listing still binds the review's terms.
    await store.upsertTrendMeta({ identifier: "topic:dune-part-three", trendId: "trend-1", displayName: "Dune", summary: null, keywords: ["Dune"], article: "Dune_(franchise)", ticker: null });
    const chain = fakeChain([
      trend("topic:dune-part-three", { reviewRequestHash: h.requestHash, reviewResponseHash: h.responseHash }),
      trend("topic:lost-review", { reviewRequestHash: "a".repeat(64), reviewResponseHash: "b".repeat(64) }),
    ]);
    const tracked = await new Collector(store, chain, sources().deps, cfg, quietLog).tracked();
    expect(tracked.map((t) => [t.identifier, t.keywords, t.article])).toEqual([
      ["topic:dune-part-three", ["Dune: Part Three", "Denis Villeneuve"], "Dune:_Part_Three"],
      ["topic:lost-review", [], null],
    ]);
  });

  test("measures every source once, then waits for each refresh interval", async () => {
    await store.insertCandidate(candidate("topic:starlink"));
    const chain = fakeChain([trend("crypto:strk", { assetClass: 0 })]);
    const s = sources();
    const c = new Collector(store, chain, s.deps, cfg, quietLog);
    const first = await c.tick(NOW);
    expect(first.measured).toEqual({ lunarcrush: 2, wikipedia: 1, gdelt: 1, nansen: 1 });
    const latest = await store.latest(["crypto:strk", "topic:starlink"]);
    expect(latest.get("crypto:strk")).toMatchObject({ lunarcrush: { value: 240, windowSec: 86_400, observedAt: LC_TO }, nansen: { value: 250_000 } });
    expect(latest.get("topic:starlink")).toMatchObject({ lunarcrush: { value: 240 }, wikipedia: { value: 5000 }, gdelt: { value: 12 } });
    // Each reading records what it counted, so a signer can count it again: LunarCrush the topic its
    // listing binds (the cashtag for crypto) over 24 whole hours ending an hour before the tick.
    const to = NOW / 1000;
    expect(latest.get("topic:starlink")?.lunarcrush?.ref).toEqual({ topic: "starlink", from: LC_TO - 86_400, to: LC_TO });
    expect(latest.get("crypto:strk")?.lunarcrush?.ref).toEqual({ topic: "$strk", from: LC_TO - 86_400, to: LC_TO });
    expect(latest.get("topic:starlink")?.gdelt?.ref).toEqual({ keywords: ["Starlink"], from: to - 86_400, to });
    expect(latest.get("topic:starlink")?.wikipedia?.ref).toMatchObject({ article: "Starlink", project: "en.wikipedia", day: "2026-10-09", from: to - 86_400 - 43_200, to: to - 43_200 });
    expect(latest.get("crypto:strk")?.nansen?.ref).toEqual({ ticker: "STRK", from: to - 86_400, to });
    const calls = s.f.calls.length;
    expect((await c.tick(NOW + 60_000)).measured).toEqual({});
    expect(s.f.calls.length).toBe(calls);
    // Thirty minutes later only GDELT is due.
    expect((await c.tick(NOW + 1_801_000)).measured).toEqual({ gdelt: 1 });
  });

  test("GDELT is not read while the method leaves it out", async () => {
    await store.insertCandidate(candidate("topic:starlink"));
    const s = sources();
    const { collectGdelt: _, ...byMethod } = cfg;
    const c = new Collector(store, fakeChain([]), s.deps, byMethod, quietLog);
    const first = await c.tick(NOW);
    expect(first.measured.gdelt).toBeUndefined();
    expect(s.f.calls.some((u) => String(u.url ?? u).includes("gdeltproject"))).toBe(false);
  });

  test("an empty GDELT answer is no reading, and waits for the refresh interval before a retry", async () => {
    await store.insertCandidate(candidate("topic:quiet-news"));
    const f = fakeFetch([
      [/gdeltproject/, () => json({})],
      [/keyword-mentions/, () => json({ success: true, metadata: { total: 1 } })],
      [/pageviews\/per-article/, () => json({ items: [{ views: 1 }] })],
    ]);
    const s = sources();
    const c = new Collector(store, fakeChain([]), { ...s.deps, gdelt: new Gdelt(f.impl, async () => {}) }, cfg, quietLog);
    const report = await c.tick(NOW);
    expect(report.measured.gdelt).toBeUndefined();
    expect(report.notes).toContain("gdelt: no timeline for topic:quiet-news");
    expect((await store.latest(["topic:quiet-news"])).get("topic:quiet-news")?.gdelt ?? null).toBeNull();
    const asked = f.calls.filter((u) => String(u).includes("gdeltproject")).length;
    await c.tick(NOW + 60_000);
    expect(f.calls.filter((u) => String(u).includes("gdeltproject")).length).toBe(asked);
  });

  test("after an empty GDELT answer, a trend whose reading still counts is asked again within the hour; one without waits its refresh", async () => {
    await store.insertCandidate(candidate("topic:starlink", { keywords: ["Starlink"] }));
    await store.insertCandidate(candidate("topic:starship", { keywords: ["Starship"] }));
    // A reading from one refresh ago: still within its 12 hours, due again now.
    await store.addMeasurement("topic:starlink", "gdelt", "articles", 40, 86_400, new Date(NOW - 28_800_000));
    const f = fakeFetch([[/gdeltproject/, () => json({})]]);
    const asked = () => f.calls.map((x) => new URL(x.url).searchParams.get("query"));
    const s = sources();
    // GDELT on the ticks' clock: two empty answers rest its lane for two minutes.
    let t = NOW;
    const gdelt = new Gdelt(f.impl, async () => {}, () => t);
    const c = new Collector(store, fakeChain([]), { ...s.deps, lunarcrush: null, nansen: null, gdelt }, { ...cfg, gdeltRefreshSec: 14_400, gdeltCandidateRefreshSec: 28_800 }, quietLog);
    await c.tick(t);
    expect(asked().sort()).toEqual(["Starlink", "Starship"]);
    t = NOW + (GDELT_EMPTY_RETRY_SEC - 60) * 1000;
    await c.tick(t);
    expect(f.calls).toHaveLength(2);
    // An hour on, only the trend whose reading would otherwise expire is asked again.
    t = NOW + GDELT_EMPTY_RETRY_SEC * 1000;
    await c.tick(t);
    expect(asked().slice(2)).toEqual(["Starlink"]);
    // Its reading expires 4 hours after the first empty answer: enough room for several tries.
    expect(GDELT_EMPTY_RETRY_SEC * 4).toBeLessThanOrEqual(SOURCE_MAX_AGE_SEC.gdelt - 28_800);
  });

  test("GDELT with no lane that can send is skipped: a note, no failure and no request", async () => {
    for (const id of ["topic:alpha", "topic:bravo", "topic:charlie"]) await store.insertCandidate(candidate(id));
    let fetched = 0;
    const gdelt = new Gdelt(undefined, async () => {}, undefined, {
      lanes: [
        {
          id: "direct",
          fetch: async () => {
            fetched++;
            throw new Error("The operation timed out.");
          },
        },
        // A route with no budget left this month (or resting).
        { id: "fallback-1", ready: () => false, fetch: async () => (fetched++, json({})) },
      ],
    });
    const s = sources();
    const c = new Collector(store, fakeChain([]), { ...s.deps, lunarcrush: null, nansen: null, gdelt }, { ...cfg, maxGdeltPerTick: 3 }, quietLog);
    const first = await c.tick(NOW);
    // The direct lane timed out and rests; nothing else could send, so the tick stops there.
    expect(first.failed).toEqual({ gdelt: 1 });
    expect(fetched).toBe(1);
    const second = await c.tick(NOW + 60_000);
    expect(second.failed).toEqual({});
    expect(second.notes).toContain("gdelt: resting after rate limiting");
    expect(fetched).toBe(1);
  });

  test("GDELT measures live trends first, and candidates at their own slower refresh", async () => {
    await store.insertCandidate(candidate("topic:starlink"));
    await store.upsertTrendMeta({ identifier: "topic:openai", trendId: "trend-1", displayName: "OpenAI", summary: null, keywords: ["OpenAI"], article: null, ticker: null });
    const f = fakeFetch([[/gdeltproject/, () => json({ timeline: [{ data: [{ value: 5 }] }] })]]);
    const s = sources();
    const c = new Collector(
      store,
      fakeChain([trend("topic:openai")]),
      { ...s.deps, lunarcrush: null, nansen: null, gdelt: new Gdelt(f.impl, async () => {}) },
      { ...cfg, maxGdeltPerTick: 1, gdeltCandidateRefreshSec: 3600 },
      quietLog,
    );
    const asked = () => f.calls.map((x) => new URL(x.url).searchParams.get("query"));
    await c.tick(NOW);
    expect(asked()).toEqual(["OpenAI"]);
    await c.tick(NOW + 60_000);
    expect(asked()).toEqual(["OpenAI", "Starlink"]);
    // Half an hour on, only the live trend is due again; the candidate waits its hour.
    await c.tick(NOW + 1_861_000);
    await c.tick(NOW + 1_921_000);
    expect(asked()).toEqual(["OpenAI", "Starlink", "OpenAI"]);
    // An hour on both are due, and the live trend still goes first.
    await c.tick(NOW + 3_661_000);
    await c.tick(NOW + 3_721_000);
    expect(asked()).toEqual(["OpenAI", "Starlink", "OpenAI", "OpenAI", "Starlink"]);
  });

  test("LunarCrush serves live trends waiting for a second source first, then the other live trends, then candidates, and stops at the reserve", async () => {
    // topic:held has only Bluesky live; topic:full also has Wikipedia; topic:queued is a candidate.
    const chain = fakeChain([trend("topic:full"), trend("topic:held")]);
    await store.upsertTrendMeta({ identifier: "topic:full", trendId: "trend-full", displayName: "Full", summary: null, keywords: ["Full"], article: null, ticker: null });
    await store.upsertTrendMeta({ identifier: "topic:held", trendId: "trend-held", displayName: "Held", summary: null, keywords: ["Held"], article: null, ticker: null });
    await store.insertCandidate(candidate("topic:queued", { keywords: ["Queued"], article: null }));
    const at = new Date(NOW - 600_000);
    for (const id of ["topic:full", "topic:held"]) await store.addMeasurement(id, "bluesky", "posts", 50, 86_400, at);
    await store.addMeasurement("topic:full", "wikipedia", "pageviews", 9_000, 86_400, at);
    // Two calls bring the account down to the reserve of 100.
    let left = 102;
    const f = fakeFetch([[/lunarcrush/, lunarSeries(() => 5, () => --left)]]);
    const s = sources();
    const report = await new Collector(store, chain, { ...s.deps, lunarcrush: lunarcrushOf(f, 100) }, cfg, quietLog).tick(NOW);
    expect(f.calls.map((x) => decodeURIComponent(new URL(x.url).pathname.split("/")[4]!))).toEqual(["held", "full"]);
    expect(report.measured.lunarcrush).toBe(2);
    expect(report.notes.some((n) => n.includes("reserve"))).toBe(true);
    expect((await store.latest(["topic:queued"])).get("topic:queued")?.lunarcrush).toBeUndefined();
  });

  test("a topic LunarCrush answers under another name gets no reading, and is not asked again for hours", async () => {
    await store.insertCandidate(candidate("topic:jensen-huang", { keywords: ["Jensen Huang"], article: null }));
    const f = fakeFetch([[/lunarcrush/, lunarSeries(() => 8, undefined, () => "$huang")]]);
    const s = sources();
    const c = new Collector(store, fakeChain([]), { ...s.deps, lunarcrush: lunarcrushOf(f) }, cfg, quietLog);
    const report = await c.tick(NOW);
    expect(report.measured.lunarcrush).toBeUndefined();
    expect(report.notes.some((n) => n.includes('answered for "$huang"'))).toBe(true);
    expect((await store.latest(["topic:jensen-huang"])).get("topic:jensen-huang")?.lunarcrush).toBeUndefined();
    // The trend's page says why, rather than "not measured yet".
    expect(c.unmeasured("topic:jensen-huang")).toEqual({ lunarcrush: "LunarCrush files this name under another topic" });
    expect(c.unmeasured("topic:other")).toEqual({});
    await c.tick(NOW + 60_000);
    expect(f.calls).toHaveLength(1);
  });

  test("LunarCrush takes at most a tick's share of readings, so the signers can always count what it took", async () => {
    for (let i = 0; i < 12; i++) await store.insertCandidate(candidate(`topic:c${i}`, { keywords: [`C${i}`], article: null }));
    const f = fakeFetch([[/lunarcrush/, lunarSeries(() => 1)]]);
    const s = sources();
    const report = await new Collector(store, fakeChain([]), { ...s.deps, lunarcrush: lunarcrushOf(f) }, { ...cfg, maxLunarcrushPerTick: 8 }, quietLog).tick(NOW);
    expect(report.measured.lunarcrush).toBe(8);
    expect(f.calls).toHaveLength(8);
  });

  test("a LunarCrush reading is renewed once its window is the refresh interval older, not every tick", async () => {
    await store.insertCandidate(candidate("topic:starlink"));
    const f = fakeFetch([[/lunarcrush/, lunarSeries(() => 3)]]);
    const s = sources();
    const c = new Collector(store, fakeChain([trend("topic:starlink")]), { ...s.deps, lunarcrush: lunarcrushOf(f) }, { ...cfg, lunarcrushRefreshSec: 7_200 }, quietLog);
    await c.tick(NOW);
    await c.tick(NOW + 3_600_000);
    expect(f.calls).toHaveLength(1);
    await c.tick(NOW + 7_200_000);
    expect(f.calls).toHaveLength(2);
  });

  test("a live trend the oracle stopped reporting while it reports others has its LunarCrush window read again, at most every three hours", async () => {
    const f = fakeFetch([[/lunarcrush/, lunarSeries(() => 3)]]);
    const s = sources();
    const stuck = trend("topic:starlink", { updatedAt: NOW / 1000 - 1_500 });
    const other = trend("topic:openai", { number: 2, slot: 1 });
    const c = new Collector(store, fakeChain([stuck, other]), { ...s.deps, lunarcrush: lunarcrushOf(f) }, { ...cfg, lunarcrushRefreshSec: 21_600 }, quietLog);
    const at = async (ms: number) => {
      other.updatedAt = (NOW + ms) / 1000 - 60;
      return c.tick(NOW + ms);
    };
    await at(0);
    expect(f.calls).toHaveLength(2);
    // An hour on, a newer window exists and only the stalled trend is read again.
    const report = await at(3_600_000);
    expect(f.calls).toHaveLength(3);
    expect(f.calls[2]!.url).toContain("/topic/starlink/");
    expect(report.notes.some((n) => n.includes("topic:starlink has had no report"))).toBe(true);
    expect((await store.latest(["topic:starlink"])).get("topic:starlink")?.lunarcrush?.observedAt).toBe(LC_TO + 3_600);
    // Not again within three hours, then once more.
    await at(2 * 3_600_000);
    await at(3 * 3_600_000);
    expect(f.calls).toHaveLength(3);
    await at(4 * 3_600_000 + 60_000);
    expect(f.calls).toHaveLength(4);
  });

  test("no trend is read again early while the oracle reports none of them", async () => {
    const f = fakeFetch([[/lunarcrush/, lunarSeries(() => 3)]]);
    const s = sources();
    const old = NOW / 1000 - 1_500;
    const c = new Collector(store, fakeChain([trend("topic:starlink", { updatedAt: old }), trend("topic:openai", { number: 2, slot: 1, updatedAt: old })]), { ...s.deps, lunarcrush: lunarcrushOf(f) }, { ...cfg, lunarcrushRefreshSec: 21_600 }, quietLog);
    await c.tick(NOW);
    await c.tick(NOW + 3_600_000);
    expect(f.calls).toHaveLength(2);
  });

  test("a reading measured with terms the trend no longer binds is left out of the queue and the oracle's readings (crypto:eth, 2026-12-04)", async () => {
    // No review: the identifier binds "$ETH" and articles that spell "eth", so a Wikipedia reading of "Ethereum" is unbound.
    await store.insertCandidate(candidate("crypto:eth", { assetClass: 0, ticker: "ETH", keywords: ["$ETH"], article: null }));
    const at = new Date(NOW - 600_000);
    const day = new Date(NOW).toISOString().slice(0, 10);
    await store.addMeasurement("crypto:eth", "lunarcrush", "creators", 14_574, 86_400, at, { topic: "$eth", from: NOW / 1000 - 90_000, to: NOW / 1000 - 3_600 });
    await store.addMeasurement("crypto:eth", "wikipedia", "pageviews", 721, 86_400, at, { article: "Ethereum", project: "en.wikipedia", day });
    await store.addMeasurement("crypto:eth", "bluesky", "posts", 626, 86_400, at, null);
    await store.addMeasurement("crypto:eth", "nansen", "netflow", 110_000, 86_400, at, { ticker: "ETH", from: NOW / 1000 - 86_400, to: NOW / 1000 });
    const c = new Collector(store, fakeChain([]), sources().deps, cfg, quietLog);
    const bound = (await c.latestBound(["crypto:eth"])).get("crypto:eth")!;
    // The unbound Wikipedia reading and the Bluesky reading that names no terms are out; LunarCrush and Nansen stay.
    expect(Object.keys(bound).sort()).toEqual(["lunarcrush", "nansen"]);
    // So the candidate has one attention source, not the two it seemed to have: it is not offered for listing.
    const all = (await store.latest(["crypto:eth"])).get("crypto:eth")!;
    expect(Object.keys(all).sort()).toEqual(["bluesky", "lunarcrush", "nansen", "wikipedia"]);
    const approved = await store.candidates("approved", 10);
    const opts = { nowSec: NOW / 1000, confirmNetflowUsd: 1, tradable: new Set<string>() };
    expect(rankQueue(approved, new Map([["crypto:eth", all]]), opts).map((x) => x.identifier)).toEqual(["crypto:eth"]);
    expect(rankQueue(approved, new Map([["crypto:eth", bound]]), opts)).toEqual([]);
    // A reading that names the terms the trend binds counts again.
    await store.addMeasurement("crypto:eth", "bluesky", "posts", 640, 86_400, new Date(NOW - 300_000), { keywords: ["$ETH"], from: NOW / 1000 - 86_700, to: NOW / 1000 - 300 });
    expect(Object.keys((await c.latestBound(["crypto:eth"])).get("crypto:eth")!).sort()).toEqual(["bluesky", "lunarcrush", "nansen"]);
  });

  test("measures Bluesky and Hacker News mentions over a day, paced, and skips keywords they cannot search", async () => {
    await store.insertCandidate(candidate("topic:starlink", { keywords: ["Starlink", "$SPCX"] }));
    await store.insertCandidate(candidate("crypto:sol", { assetClass: 0, keywords: ["$SOL"], article: null }));
    const f = fakeFetch([
      [/searchPosts/, () => json({ posts: [], hitsTotal: 321 })],
      [/search_by_date/, () => json({ hits: [], nbHits: 11 })],
    ]);
    const quick = { fetchImpl: f.impl, sleep: async () => {} };
    const s = sources();
    const deps = { ...s.deps, lunarcrush: null, bluesky: new Bluesky("https://api.bsky.app", quick), hn: new HackerNews("https://hn.algolia.com/api/v1", quick) };
    const c = new Collector(store, fakeChain([]), deps, { ...cfg, blueskyRefreshSec: 1800, hnRefreshSec: 3600 }, quietLog);
    const report = await c.tick(NOW);
    expect(report.measured).toMatchObject({ bluesky: 1, hn: 1 });
    expect((await store.latest(["topic:starlink"])).get("topic:starlink")).toMatchObject({ bluesky: { value: 321, windowSec: 86_400 }, hn: { value: 11, windowSec: 86_400 } });
    // A cashtag alone is no search on either.
    expect((await store.latest(["crypto:sol"])).get("crypto:sol")?.bluesky).toBeUndefined();
    const q = new URL(f.calls.find((x) => x.url.includes("searchPosts"))!.url).searchParams;
    expect([q.get("q"), q.get("since"), q.get("until")]).toEqual(["Starlink", "2026-10-09T12:00:00Z", "2026-10-10T12:00:00Z"]);
    // Hacker News counts the same closed window, so it can be counted again later.
    const h = new URL(f.calls.find((x) => x.url.includes("search_by_date"))!.url).searchParams;
    expect(h.get("numericFilters")).toBe(`created_at_i>${NOW / 1000 - 86_400},created_at_i<=${NOW / 1000}`);
    // Bluesky refreshes after 30 minutes, Hacker News after an hour.
    const calls = f.calls.length;
    expect((await c.tick(NOW + 60_000)).measured).toEqual({});
    expect(f.calls.length).toBe(calls);
    expect((await c.tick(NOW + 1_801_000)).measured).toMatchObject({ bluesky: 1 });
    expect((await c.tick(NOW + 1_802_000)).measured.hn).toBeUndefined();
  });

  test("from the method's switch Bluesky counts distinct authors, and a count of posts from before it is read again at once", async () => {
    const at = BLUESKY_AUTHORS_FROM_SEC * 1000 + 10 * 60_000;
    await store.insertCandidate(candidate("topic:starlink", { keywords: ["Starlink"] }));
    await store.addMeasurement("topic:starlink", "bluesky", "posts", 321, 86_400, new Date(at - 15 * 60_000), { keywords: ["Starlink"], from: at / 1000 - 900 - 86_400, to: at / 1000 - 900 });
    // Fifty posts by twenty people, one page.
    const f = fakeFetch([[/searchPosts/, () => json({ posts: Array.from({ length: 50 }, (_, i) => ({ author: { did: `did:plc:p${i % 20}` } })), hitsTotal: 50 })]]);
    const s = sources();
    const deps = { ...s.deps, lunarcrush: null, nansen: null, bluesky: new Bluesky("https://api.bsky.app", { fetchImpl: f.impl, sleep: async () => {} }) };
    const c = new Collector(store, fakeChain([]), deps, { ...cfg, collectGdelt: false, blueskyRefreshSec: 1800 }, quietLog);
    // The posts reading is fifteen minutes old, well inside its refresh, but the method in force no longer counts it.
    expect((await c.tick(at)).measured).toMatchObject({ bluesky: 1 });
    expect((await store.latest(["topic:starlink"])).get("topic:starlink")?.bluesky?.value).toBe(20);
    const q = new URL(f.calls[0]!.url).searchParams;
    expect([q.get("limit"), q.get("sort")]).toEqual(["100", "latest"]);
    // Now it counts: the next refresh waits its turn.
    expect((await c.tick(at + 60_000)).measured.bluesky).toBeUndefined();
  });

  test("from the hashtag switch a trend bound to a hashtag is searched with its word, and a reading taken with the old query is read again at once", async () => {
    const at = BLUESKY_TAG_WORDS_FROM_SEC * 1000 + 60_000;
    // A trend without a review binds keywords that spell its identifier, a hashtag among them.
    const keywords = ["premier league", "#Premier League"];
    await store.insertCandidate(candidate("topic:premier-league", { keywords }));
    await store.insertCandidate(candidate("topic:starlink", { keywords: ["Starlink"] }));
    for (const [id, kw] of [["topic:premier-league", keywords], ["topic:starlink", ["Starlink"]]] as const) {
      await store.addMeasurement(id, "bluesky", "authors", 5, 86_400, new Date(at - 5 * 60_000), { keywords: [...kw], from: at / 1000 - 300 - 86_400, to: at / 1000 - 300 });
    }
    const f = fakeFetch([[/searchPosts/, () => json({ posts: Array.from({ length: 30 }, (_, i) => ({ author: { did: `did:plc:p${i}` } })) })]]);
    const s = sources();
    const deps = { ...s.deps, lunarcrush: null, nansen: null, bluesky: new Bluesky("https://api.bsky.app", { fetchImpl: f.impl, sleep: async () => {} }) };
    const c = new Collector(store, fakeChain([]), deps, { ...cfg, collectGdelt: false, blueskyRefreshSec: 1800 }, quietLog);
    // Both readings are five minutes old; only the one whose query changed is read again.
    expect((await c.tick(at)).measured).toMatchObject({ bluesky: 1 });
    expect(f.calls.map((x) => new URL(x.url).searchParams.get("q"))).toEqual(['"premier league" | "Premier League"']);
    expect((await store.latest(["topic:premier-league"])).get("topic:premier-league")?.bluesky?.value).toBe(30);
    expect((await c.tick(at + 60_000)).measured.bluesky).toBeUndefined();
  });

  test("Wikipedia asks for the newest day every few minutes until Wikimedia publishes it, then takes it at once", async () => {
    const at = Date.parse("2026-10-10T01:00:00Z");
    await store.insertCandidate(candidate("topic:starlink"));
    await store.addMeasurement("topic:starlink", "wikipedia", "pageviews", 5_000, 86_400, new Date(Date.parse("2026-10-09T04:00:00Z")), {
      article: "Starlink",
      project: "en.wikipedia",
      day: "2026-10-08",
      from: Date.parse("2026-10-08T00:00:00Z") / 1000,
      to: Date.parse("2026-10-09T00:00:00Z") / 1000,
    });
    let published = false;
    const f = fakeFetch([[/pageviews\/per-article/, (url) => (url.includes("20261009") && published ? json({ items: [{ views: 7_000 }] }) : json({ type: "not found" }, 404))]]);
    const s = sources();
    const deps = { ...s.deps, lunarcrush: null, nansen: null, wikipedia: new Wikipedia("Bot/1.0 (https://example.org)", "en.wikipedia", f.impl, { sleep: async () => {} }) };
    const c = new Collector(store, fakeChain([]), deps, { ...cfg, collectGdelt: false }, quietLog);
    // Not published yet: asked once, nothing recorded; the day before holds.
    expect((await c.tick(at)).measured.wikipedia).toBeUndefined();
    expect(f.calls.filter((x) => x.url.includes("20261009"))).toHaveLength(1);
    expect((await store.latest(["topic:starlink"])).get("topic:starlink")?.wikipedia?.value).toBe(5_000);
    // Not asked again within the poll.
    await c.tick(at + 60_000);
    expect(f.calls).toHaveLength(1);
    // Published: taken at the next poll, minutes after, not on a six-hour refresh.
    published = true;
    expect((await c.tick(at + WIKIPEDIA_POLL_SEC * 1000)).measured).toMatchObject({ wikipedia: 1 });
    const latest = (await store.latest(["topic:starlink"])).get("topic:starlink")?.wikipedia;
    expect(latest?.value).toBe(7_000);
    expect((latest?.ref as { day?: string }).day).toBe("2026-10-09");
    // A finished day's views do not change: not asked again until the next day can be published.
    await c.tick(at + 2 * WIKIPEDIA_POLL_SEC * 1000);
    await c.tick(at + 6 * 3_600_000);
    expect(f.calls).toHaveLength(2);
  });

  test("marks a candidate live when the oracle lists it and carries its metadata over", async () => {
    const { candidate: c } = await store.insertCandidate(candidate("topic:openai", { displayName: "OpenAI", keywords: ["OpenAI", "ChatGPT"] }));
    const chain = fakeChain([trend("topic:openai", { status: "Retired", createdAt: 1 }), trend("topic:openai.2", { createdAt: Math.floor(c.createdAt.getTime() / 1000) })]);
    const listed = await new Collector(store, chain, sources().deps, cfg, quietLog).syncListings();
    expect(listed).toEqual(["topic:openai.2"]);
    expect((await store.candidate(c.id))?.status).toBe("live");
    expect((await store.trendMeta()).get("topic:openai.2")).toMatchObject({ displayName: "OpenAI", keywords: ["OpenAI", "ChatGPT"] });
  });
});

describe("retired trends", () => {
  const T = NOW / 1000;
  /** A trend retired at `retiredAt` after its last update at `updatedAt`. */
  const retired = (identifier: string, updatedAt: number, retiredAt: number, createdAt = T - 86_400) =>
    trend(identifier, { status: "Retired", createdAt, updatedAt, statusSince: retiredAt });
  const live = async (identifier: string, over: Partial<NewCandidate> = {}) => {
    const { candidate: c } = await store.insertCandidate(candidate(identifier, over));
    await store.markLive(c, identifier, `trend-${c.id}`);
    return c;
  };

  test("a topic re-approved by an admin with terms of its own loses its AI review and goes back in the queue", async () => {
    const review = await store.saveReview({ provider: "anthropic", model: "test", request: '{"q":"uber"}', response: '{"keywords":["Uber Technologies"]}' } as never);
    const c = await live("equity:uber", { assetClass: 1, ticker: "UBER", keywords: ["Uber Technologies"], article: "Uber", review });
    await store.unlist(c.id, "retired");
    const row = await store.decide(c.id, "approved", "admin-1", { keywords: ["Uber", "$UBER"] }, true);
    expect(row).toMatchObject({ status: "approved", keywords: ["Uber", "$UBER"], reviewRequestHash: null, reviewResponseHash: null });
    // Without the drop, the review stays.
    const kept = await store.decide(c.id, "approved", "admin-1", { summary: "Ride-hailing" });
    expect(kept?.reviewRequestHash).toBeNull();
  });

  test("a trend the oracle let go stale puts its topic back in the queue, measured and listed again as .2", async () => {
    const eth = await live("crypto:eth", { assetClass: 0, ticker: "ETH", keywords: ["$ETH"], article: null });
    // The oracle stopped at T - 9 h; the keeper retired the trend 2 h 1 s later.
    const outage = retired("crypto:eth", T - 32_400, T - 32_400 + STALE_RETIRE_SEC + 1);
    const c = new Collector(store, fakeChain([{ ...outage, assetClass: 0 }]), sources().deps, cfg, quietLog);
    const report = await c.tick(NOW);
    expect(report.requeued).toEqual(["crypto:eth"]);
    expect((await store.candidate(eth.id))?.status).toBe("approved");
    // Back in the queue, so the collector keeps measuring it.
    expect((await c.tracked()).map((t) => [t.identifier, t.live])).toEqual([["crypto:eth", false]]);
    expect(report.measured.lunarcrush).toBe(1);
    expect(report.measured.nansen).toBe(1);
    // A second pass changes nothing.
    expect(await c.syncRetirements()).toEqual({ requeued: [], retired: [] });

    // The oracle lists it again as crypto:eth.2; the candidate goes live with its metadata.
    const relisted = trend("crypto:eth.2", { assetClass: 0, createdAt: Math.floor(Date.now() / 1000) });
    const after = new Collector(store, fakeChain([{ ...outage, assetClass: 0 }, relisted]), sources().deps, cfg, quietLog);
    expect((await after.tick(NOW + 120_000)).listed).toEqual(["crypto:eth.2"]);
    expect((await store.candidate(eth.id))?.status).toBe("live");
    expect((await store.trendMeta()).get("crypto:eth.2")).toMatchObject({ ticker: "ETH", keywords: ["$ETH"] });
    expect(await after.syncRetirements()).toEqual({ requeued: [], retired: [] });
  });

  test("a trend that cooled and retired takes its topic out of the queue for good", async () => {
    const faded = await live("topic:faded");
    // Updated a minute before it retired from Cooling.
    const chain = fakeChain([retired("topic:faded", T - 600, T - 540)]);
    expect(await new Collector(store, chain, sources().deps, cfg, quietLog).syncRetirements()).toEqual({ requeued: [], retired: ["topic:faded"] });
    expect((await store.candidate(faded.id))?.status).toBe("retired");
    expect(await new Collector(store, chain, sources().deps, cfg, quietLog).tracked()).toEqual([]);
    // An admin can still approve it again.
    expect((await store.decide(faded.id, "approved", "admin-1"))?.status).toBe("approved");
  });

  test("only the newest listing decides, and a listing still live keeps the topic live", async () => {
    const a = await live("topic:again");
    const b = await live("topic:busy");
    const chain = fakeChain([
      // An old listing faded, then the topic came back as .2 and went stale in an outage.
      retired("topic:again", T - 90_000, T - 89_000, T - 100_000),
      retired("topic:again.2", T - 20_000, T - 20_000 + STALE_RETIRE_SEC, T - 50_000),
      retired("topic:busy", T - 90_000, T - 80_000, T - 100_000),
      trend("topic:busy.2", { status: "Cooling", createdAt: T - 50_000 }),
    ]);
    expect(await new Collector(store, chain, sources().deps, cfg, quietLog).syncRetirements()).toEqual({ requeued: ["topic:again"], retired: [] });
    expect((await store.candidate(a.id))?.status).toBe("approved");
    expect((await store.candidate(b.id))?.status).toBe("live");
  });

  test("rotation: a full board retires the faded trend for good and lists a stronger candidate", async () => {
    const rules = { maxLive: 2, minAgeSec: 36 * 3600, fadeRatio: 0.6, timeoutSec: 6 * 3600, listGraceSec: 1200, staleWindowSec: STALE_RETIRE_SEC, cooldownSec: 3600, confirmNetflowUsd: 100_000 };
    const rotating = { ...cfg, rotation: rules };
    const faded = await live("topic:faded");
    await live("topic:strong");
    const { candidate: next } = await store.insertCandidate(candidate("topic:next"));
    await store.addMeasurement("topic:next", "lunarcrush", "creators", 4_000, 86_400, new Date(NOW - 600_000), lunarRef("next"));
    await store.addMeasurement("topic:next", "bluesky", "posts", 300, 86_400, new Date(NOW - 600_000), blueskyRef("next"));
    await store.addMeasurement("topic:faded", "lunarcrush", "creators", 100, 86_400, new Date(NOW - 600_000), lunarRef("faded"));
    await store.addMeasurement("topic:strong", "lunarcrush", "creators", 9_000, 86_400, new Date(NOW - 600_000), lunarRef("strong"));
    const board = [trend("topic:faded.2", { index: 12, peakIndex: 50, createdAt: T - 48 * 3600 }), trend("topic:strong", { index: 70, peakIndex: 80, createdAt: T - 72 * 3600 })];

    // Pinned, it stays; unpinned, it rotates out for the stronger candidate.
    await store.setPin("topic:faded", true, "admin-1");
    expect(await new Collector(store, fakeChain(board), sources().deps, rotating, quietLog).rotate(T)).toBeNull();
    await store.setPin("topic:faded", false, "admin-1");
    const c = new Collector(store, fakeChain(board), sources().deps, rotating, quietLog);
    expect(await c.rotate(T)).toBe("rotating out topic:faded.2 for topic:next");
    expect((await store.activeRotation())?.identifier).toBe("topic:faded.2");
    // One at a time: the next step only waits on it.
    expect(await c.rotate(T + 60)).toBe("rotating out topic:faded.2");

    // The oracle stopped updating it; the keeper retired it as stale. Its topic retires, it does
    // not go back in the queue, and the rotation is done.
    const gone = retired("topic:faded.2", T, T + STALE_RETIRE_SEC + 1, T - 48 * 3600);
    const after = new Collector(store, fakeChain([gone, board[1]!]), sources().deps, rotating, quietLog);
    const report = await after.tick(NOW + (STALE_RETIRE_SEC + 60) * 1000);
    expect(report.retired).toEqual(["topic:faded"]);
    expect(report.requeued).toEqual([]);
    expect(report.rotation).toBe("rotated out topic:faded.2");
    expect((await store.candidate(faded.id))?.status).toBe("retired");
    expect(await store.activeRotation()).toBeNull();
    expect((await store.rotations())[0]?.status).toBe("done");
    expect((await store.candidate(next.id))?.status).toBe("approved");
  });

  test("rotation: a rotation that never retires is called off, and one rotation runs at a time", async () => {
    const r = await store.startRotation({ identifier: "topic:a.2", base: "topic:a", trendId: "trend-1", replacement: null, reason: "test" });
    expect(r).not.toBeNull();
    expect(await store.startRotation({ identifier: "topic:b", base: "topic:b", trendId: "trend-2", replacement: null, reason: "test" })).toBeNull();
    const c = new Collector(store, fakeChain([trend("topic:a.2")]), sources().deps, { ...cfg, rotation: { maxLive: 20, minAgeSec: 1, fadeRatio: 0.6, timeoutSec: 3600, listGraceSec: 999_999, staleWindowSec: STALE_RETIRE_SEC, cooldownSec: 3600, confirmNetflowUsd: 0 } }, quietLog);
    expect(await c.rotate(Math.floor(r!.startedAt.getTime() / 1000) + 3601)).toBe("rotation of topic:a.2 timed out");
    expect((await store.rotations())[0]).toMatchObject({ status: "cancelled" });
    expect((await store.rotations())[0]?.reason).toContain("timed out");
  });

  test("rotation: the board never shrinks, so a trend whose slot no new trend took stays", async () => {
    const rules = { maxLive: 2, minAgeSec: 36 * 3600, fadeRatio: 0.6, timeoutSec: 6 * 3600, listGraceSec: 1200, staleWindowSec: STALE_RETIRE_SEC, cooldownSec: 3600, confirmNetflowUsd: 0 };
    const rotating = { ...cfg, rotation: rules };
    await live("topic:faded");
    await live("topic:strong");
    await store.insertCandidate(candidate("topic:next"));
    await store.addMeasurement("topic:next", "lunarcrush", "creators", 4_000, 86_400, new Date(Date.now() - 600_000), lunarRef("next"));
    await store.addMeasurement("topic:next", "bluesky", "posts", 300, 86_400, new Date(Date.now() - 600_000), blueskyRef("next"));
    await store.addMeasurement("topic:faded", "lunarcrush", "creators", 100, 86_400, new Date(Date.now() - 600_000), lunarRef("faded"));
    await store.addMeasurement("topic:strong", "lunarcrush", "creators", 9_000, 86_400, new Date(Date.now() - 600_000), lunarRef("strong"));
    const r = await store.startRotation({ identifier: "topic:faded.2", base: "topic:faded", trendId: "trend-1", replacement: "topic:next", reason: "test" });
    const s0 = Math.floor(r!.startedAt.getTime() / 1000);
    const at = (updatedAt: number) => [trend("topic:faded.2", { index: 12, peakIndex: 50, createdAt: s0 - 48 * 3600, updatedAt }), trend("topic:strong", { index: 70, peakIndex: 80, createdAt: s0 - 72 * 3600 })];
    const step = (board: ChainTrend[], nowSec: number) => new Collector(store, fakeChain(board), sources().deps, rotating, quietLog).rotate(nowSec);

    // A new trend listed in its place: the rotation waits for the registry to retire it.
    expect(await step([...at(s0 - 60), trend("topic:next")], s0 + 1500)).toBe("rotating out topic:faded.2");
    // Within the grace the oracle may still list one.
    expect(await step(at(s0 - 60), s0 + 600)).toBe("rotating out topic:faded.2");
    // Past it with nothing listed, it is called off while the oracle can still update the trend.
    expect(await step(at(s0 - 60), s0 + 1500)).toBe("rotation of topic:faded.2 called off: no new trend took its slot");
    expect((await store.rotations())[0]).toMatchObject({ status: "cancelled" });

    // The next rotation waits out the cooldown, though the same trend still qualifies.
    expect(await step(at(s0 + 1500), s0 + 1600)).toBeNull();
    expect(await step(at(s0 + 1500), s0 + 1500 + 3700)).toBe("rotating out topic:faded.2 for topic:next");

    // Too close to the stale window to bring it back in time: it is left to retire, and the
    // oracle lists the queue as soon as a candidate qualifies.
    const r2 = (await store.activeRotation())!;
    const s1 = Math.floor(r2.startedAt.getTime() / 1000);
    expect(await step(at(s1 + 3700 - STALE_RETIRE_SEC + 600), s1 + 3700)).toBe("rotating out topic:faded.2");
  });

  test("the new source names survive the schema being applied again, and unknown ones are refused", async () => {
    await applySchema(sql);
    await applySchema(sql);
    for (const source of ["bluesky_trend", "coingecko_trending", "geckoterminal_trending"] as const) {
      expect((await store.insertCandidate(candidate(`topic:${source}`, { source }))).created).toBe(true);
    }
    await store.addMeasurement("topic:x", "bluesky", "posts", 5, 86_400, new Date(NOW));
    await store.addMeasurement("topic:x", "hn", "mentions", 2, 86_400, new Date(NOW));
    await expect(sql`INSERT INTO candidates (identifier, display_name, asset_class, source) VALUES ('topic:bad', 'b', 6, 'myspace')`.then(() => "inserted")).rejects.toThrow();
    await expect(sql`INSERT INTO measurements (identifier, source, metric, value, window_sec, observed_at) VALUES ('topic:x', 'myspace', 'm', 1, 1, now())`.then(() => "inserted")).rejects.toThrow();
  });

  test("the retired status survives the schema being applied again", async () => {
    await applySchema(sql);
    await applySchema(sql);
    const c = await live("topic:twice");
    expect(await store.unlist(c.id, "retired")).toBe(true);
    expect(await store.unlist(c.id, "approved")).toBe(false);
    expect((await store.candidate(c.id))?.status).toBe("retired");
    await expect(sql`UPDATE candidates SET status = 'gone' WHERE id = ${c.id}`.then(() => "updated")).rejects.toThrow();
  });
});
