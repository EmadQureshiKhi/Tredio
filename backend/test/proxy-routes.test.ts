import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { Sql } from "../src/db";
import { GLOBAL_PROXY_VARS, loadConfig } from "../src/config";
import { Bluesky } from "../src/sources/bluesky";
import { CoinGecko } from "../src/sources/coingecko";
import { GeckoTerminal } from "../src/sources/geckoterminal";
import { HackerNews } from "../src/sources/hackernews";
import { Polite } from "../src/sources/polite";
import {
  FALLBACK_PACE_SLACK_DAYS,
  FALLBACK_TIMEOUT_MS,
  type FallbackUsageStore,
  fallbackBudgets,
  KEYLESS_FALLBACK_HOSTS,
  OVERHEAD_BYTES_PER_REQUEST,
  pacedShare,
  pgFallbackUsage,
  ProxyFallback,
  type UsageRow,
} from "../src/sources/proxy-pool";
import { ROUTE_AUTH_REST_MS, ROUTE_FIRST_REST_MS, ROUTE_MAX_REST_MS, RouteHealth, routeFailure } from "../src/sources/route-health";
import { maskKey, proxyHost, validRoutes } from "../src/sources/proxy-routes";
import { Gdelt } from "../src/sources/gdelt";
import type { Fetch } from "../src/sources/http";
import { fakeFetch, json, testDb } from "./helpers";

let sql: Sql;
beforeAll(async () => {
  sql = await testDb();
});
afterAll(async () => {
  await sql.end();
});
const at = new Date("2026-10-13T12:00:00Z");
const proxyOf = (init?: RequestInit) => (init as { proxy?: string } | undefined)?.proxy;

describe("proxy routes", () => {
  test("refuses two entries naming the same route, and malformed ones, by position, never echoing them", () => {
    expect(validRoutes(["http://u:p@h:1", "http://u:p@h:2"])).toHaveLength(2);
    expect(() => validRoutes(["http://u:p@h:1", "http://u:other@h:1"])).toThrow("PROXY_ROUTES entries 1 and 2 are the same proxy");
    expect(() => validRoutes(["socks5://u:hunter2@h:1"])).toThrow("PROXY_ROUTES entry 1 must be an http:// or https:// proxy");
    expect(() => validRoutes(["http://u:p@h:1", "hunter2"])).toThrow(/^PROXY_ROUTES entry 2 is not a URL/);
    for (const bad of [["socks5://u:hunter2@h:1"], ["http://u:p@h:1", "hunter2"]]) {
      try {
        validRoutes(bad);
      } catch (e) {
        expect((e as Error).message).not.toContain("hunter2");
      }
    }
    expect(proxyHost("http://u:p@p.example.net")).toBe("p.example.net:80 (user ...u)");
    expect(proxyHost("http://user-name:secret@10.0.0.1:6000")).toBe("10.0.0.1:6000 (user ...name)");
    expect(proxyHost("not a url")).toBe("invalid proxy");
    expect(maskKey("abcdef123456")).toBe("...3456");
  });

  test("no other source sends a route, even when handed one", async () => {
    const f = fakeFetch([
      [/searchPosts/, () => json({ hitsTotal: 1 })],
      [/search_by_date/, () => json({ nbHits: 1 })],
      [/search\/trending/, () => json({ coins: [] })],
      [/trending_pools/, () => json({ data: [] })],
    ]);
    const quick = { fetchImpl: f.impl, sleep: async () => {} };
    await new Bluesky("https://api.bsky.app", quick).mentions(["Bitcoin"], 0, 86_400);
    await new HackerNews("https://hn.algolia.com/api/v1", quick).mentions(["Bitcoin"], 0);
    await new CoinGecko("https://api.coingecko.com/api/v3", quick).trending();
    await new GeckoTerminal("https://api.geckoterminal.com/api/v2", quick).trendingPools();
    await new Polite("t", { spacingMs: 0, ...quick }).json("https://api.bsky.app/xrpc/app.bsky.feed.searchPosts", { proxy: "http://u:p@px:1" } as RequestInit);
    expect(f.calls).toHaveLength(5);
    expect(f.calls.every((c) => proxyOf(c.init) === undefined)).toBe(true);
  });

  test("the backend refuses a process-wide proxy, and checks PROXY_ROUTES at start", () => {
    const base = { DATABASE_URL: "postgres://unused", ORACLE_TOKEN: "t".repeat(32) };
    for (const v of GLOBAL_PROXY_VARS) expect(() => loadConfig({ ...base, [v]: "http://u:p@px:1" })).toThrow(`${v} must be unset`);
    expect(loadConfig({ ...base, PROXY_ROUTES: "http://u:p@px:1,http://u:p@px:2" }).PROXY_ROUTES).toHaveLength(2);
    expect(() => loadConfig({ ...base, PROXY_ROUTES: "http://u:p@px:1,http://u:p@px:1" })).toThrow("same proxy");
  });
});

describe("keyless fallback through the routes", () => {
  const proxies = ["http://u:p@px1:1", "http://u:p@px2:2"];
  const answer = (status: number) => () => new Response(status === 200 ? '{"ok":true}' : "no", { status });
  // The month's last day, when a budget's pace has opened all of it.
  const lastDay = () => Date.parse("2026-10-31T12:00:00Z");

  test("calls directly first; a refusal, a failure or no answer from a keyless source retries once through a route", async () => {
    const f = fakeFetch([
      [/api\.bsky\.app\/limited/, (_u, init) => (proxyOf(init) ? answer(200)() : answer(429)())],
      [/hn\.algolia\.com\/blocked/, (_u, init) => (proxyOf(init) ? answer(200)() : answer(403)())],
      [/api\.coingecko\.com\/broken/, (_u, init) => (proxyOf(init) ? answer(200)() : answer(502)())],
      [
        /wikimedia\.org\/unreachable/,
        (_u, init) => {
          if (proxyOf(init)) return answer(200)();
          throw new Error("Unable to connect. Is the computer able to access the url?");
        },
      ],
      [/api\.geckoterminal\.com\/ok/, answer(200)],
      [/api\.geckoterminal\.com\/missing/, answer(404)],
    ]);
    const fetchVia = new ProxyFallback(proxies, { now: lastDay }).wrap(f.impl);
    expect((await fetchVia("https://api.bsky.app/limited")).status).toBe(200);
    expect(f.calls.map((c) => proxyOf(c.init))).toEqual([undefined, "http://u:p@px1:1"]);
    expect((await fetchVia("https://hn.algolia.com/blocked")).status).toBe(200);
    expect(proxyOf(f.calls[3]!.init)).toBe("http://u:p@px2:2");
    expect((await fetchVia("https://api.coingecko.com/broken")).status).toBe(200);
    expect(await (await fetchVia("https://wikimedia.org/unreachable")).json()).toEqual({ ok: true });
    expect(f.calls.map((c) => proxyOf(c.init) !== undefined)).toEqual([false, true, false, true, false, true, false, true]);
    // Answers, a 404 among them, never touch a route, even when the caller passes one.
    expect((await fetchVia("https://api.geckoterminal.com/ok", { proxy: proxies[0] } as RequestInit)).status).toBe(200);
    expect((await fetchVia("https://api.geckoterminal.com/missing")).status).toBe(404);
    expect(f.calls.slice(8).every((c) => proxyOf(c.init) === undefined)).toBe(true);
  });

  test("the retry gets a timeout of its own after the caller's ran out, and a caller's own cancel is never retried", async () => {
    const seen: Array<{ proxy?: string; signal?: AbortSignal | null }> = [];
    const hangsDirectly: Fetch = (_url, init) => {
      seen.push({ proxy: proxyOf(init), signal: init?.signal });
      if (proxyOf(init)) return Promise.resolve(answer(200)());
      // The direct path never answers; only the caller's signal ends the wait.
      return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    };
    const fetchVia = new ProxyFallback(proxies, { now: lastDay }).wrap(hangsDirectly);
    const res = await fetchVia("https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=x", { signal: AbortSignal.timeout(20) });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.signal!.aborted).toBe(true);
    expect(seen[1]!.proxy).toBe(proxies[0]);
    expect(seen[1]!.signal).not.toBe(seen[0]!.signal);
    expect(seen[1]!.signal!.aborted).toBe(false);
    // A deliberate abort is the caller's own choice: no route.
    const ctl = new AbortController();
    const pending = fetchVia("https://api.bsky.app/xrpc/x", { signal: ctl.signal });
    ctl.abort();
    await expect(pending).rejects.toThrow();
    expect(seen).toHaveLength(3);
    // A route that does not answer within the fallback's own timeout fails like an unreachable one.
    const hangs: Fetch = (_url, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    const health = new RouteHealth();
    const err = await new ProxyFallback(proxies, { now: lastDay, health, timeoutMs: 20 })
      .wrap(hangs)("https://api.bsky.app/xrpc/x", { signal: AbortSignal.timeout(20) })
      .catch((e: Error) => e.message);
    expect(err).toContain("proxy fallback via px1:1 (user ...u) failed");
    expect(health.ready(proxies[0]!)).toBe(false);
    expect(FALLBACK_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
  });

  test("never reaches anything but the listed keyless hosts through a route", async () => {
    const f = fakeFetch([
      [/fails/, () => new Response("down", { status: 503 })],
      [/./, answer(429)],
    ]);
    const fetchVia = new ProxyFallback(proxies, { now: lastDay }).wrap(f.impl);
    for (const url of [
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      "https://api.example.com/v1/models",
      "https://api.nansen.ai/api/v1/smart-money/netflow",
      "https://lunarcrush.com/api4/public/topics/list/v1",
      "https://api.example.org/v1/orders",
      "http://localhost:4100/v1/relay",
      "https://api.bsky.app.evil.example/xrpc",
    ]) {
      expect((await fetchVia(url)).status).toBe(429);
      expect((await fetchVia(`${url}/fails`)).status).toBe(503);
    }
    expect(f.calls.every((c) => proxyOf(c.init) === undefined)).toBe(true);
    expect([...KEYLESS_FALLBACK_HOSTS].sort()).toEqual(["api.bsky.app", "api.coingecko.com", "api.gdeltproject.org", "api.geckoterminal.com", "en.wikipedia.org", "hn.algolia.com", "wikimedia.org"]);
  });

  test("every route serves the keyless fallback in turn", async () => {
    const all = ["http://u:p@one:1", "http://u:p@two:2", "http://u:p@three:3"];
    const f = fakeFetch([[/./, (_u, init) => (proxyOf(init) ? answer(200)() : answer(429)())]]);
    const pool = new ProxyFallback(all, { now: lastDay });
    for (let i = 0; i < 3; i++) await pool.wrap(f.impl)("https://api.bsky.app/x");
    expect(f.calls.map((c) => proxyOf(c.init)).filter(Boolean)).toEqual(all);
    expect(pool.lanes(f.impl).map((l) => l.id)).toEqual(["fallback-1", "fallback-2", "fallback-3"]);
  });

  test("when the route fails, the caller gets the direct answer, and the route rests before it is tried again", async () => {
    let t = lastDay();
    const health = new RouteHealth(() => t);
    const f = fakeFetch([
      [
        /api\.bsky\.app/,
        (_u, init) => {
          if (proxyOf(init) === proxies[0]) return new Response("", { status: 407 });
          if (proxyOf(init) === proxies[1]) throw new Error("connect ECONNREFUSED");
          return new Response("slow down", { status: 429 });
        },
      ],
    ]);
    const fetchVia = new ProxyFallback(proxies, { health, now: () => t }).wrap(f.impl);
    const first = await fetchVia("https://api.bsky.app/x");
    expect(first.status).toBe(429);
    expect(await first.text()).toBe("slow down");
    expect(health.ready(proxies[0]!)).toBe(false);
    expect((await fetchVia("https://api.bsky.app/x")).status).toBe(429);
    expect(health.ready(proxies[1]!)).toBe(false);
    // Both routes rest: the next call goes directly only.
    const before = f.calls.length;
    expect((await fetchVia("https://api.bsky.app/x")).status).toBe(429);
    expect(f.calls.length).toBe(before + 1);
    expect(health.resting().map((r) => [r.route, r.reason])).toEqual([
      ["px1:1 (user ...u)", "auth"],
      ["px2:2 (user ...u)", "down"],
    ]);
    // The unreachable route is back after its first rest; the one refusing its credentials only after an hour.
    t += ROUTE_FIRST_REST_MS;
    expect(health.ready(proxies[1]!)).toBe(true);
    expect(health.ready(proxies[0]!)).toBe(false);
    t += ROUTE_AUTH_REST_MS;
    expect(health.ready(proxies[0]!)).toBe(true);
  });

  test("a route failing again and again rests twice as long each time, up to an hour, and one answer clears it", () => {
    let t = 0;
    const h = new RouteHealth(() => t);
    const route = "http://u:p@px:1";
    const rests: number[] = [];
    for (let i = 0; i < 6; i++) {
      h.fail(route, "down");
      rests.push(h.resting()[0]!.until - t);
      t = h.resting()[0]!.until;
    }
    expect(rests).toEqual([5, 10, 20, 40, 60, 60].map((m) => m * 60_000));
    expect(ROUTE_MAX_REST_MS).toBe(60 * 60_000);
    h.ok(route);
    expect(h.ready(route)).toBe(true);
    h.fail(route, "down");
    expect(h.resting()[0]!.until - t).toBe(ROUTE_FIRST_REST_MS);
    // What an answer through a route says about the route itself.
    expect(routeFailure(407, false)).toBe("auth");
    expect(routeFailure(502, true)).toBe("down");
    expect(routeFailure(502, false)).toBeNull();
    expect(routeFailure(429, true)).toBeNull();
  });

  test("the fallback and GDELT's lanes share what they learn about a route: one refusing its credentials is skipped by both", async () => {
    const health = new RouteHealth();
    const f = fakeFetch([[/./, (_u, init) => (proxyOf(init) === proxies[0] ? new Response("", { status: 407 }) : answer(200)())]]);
    const pool = new ProxyFallback(proxies, { health, now: lastDay });
    const lanes = pool.lanes(f.impl);
    await lanes[0]!.fetch("https://api.gdeltproject.org/api/v2/doc/doc?query=x").catch(() => null);
    expect(health.ready(proxies[0]!)).toBe(false);
    expect(lanes.map((l) => l.ready())).toEqual([false, true]);
    expect(pool.restingRoutes().map((r) => r.reason)).toEqual(["auth"]);
    // The keyless fallback skips it too.
    const fallback = pool.wrap(fakeFetch([[/./, (_u, init) => (proxyOf(init) ? answer(200)() : answer(429)())]]).impl);
    await fallback("https://api.bsky.app/x");
  });

  test("each source spends its own budget, and a new month starts again", async () => {
    let now = Date.parse("2026-10-31T23:00:00Z");
    const big = "x".repeat(100_000);
    const f = fakeFetch([[/./, (_u, init) => (proxyOf(init) ? new Response(big) : answer(429)())]]);
    const budgets = fallbackBudgets(1_000_000, 0.5);
    expect(budgets.gdelt).toBe(500_000);
    expect(budgets.wikipedia).toBe(150_000);
    expect(budgets.wikipedia + budgets.bluesky + budgets.hn + budgets.coingecko).toBeLessThanOrEqual(500_000);
    const pool = new ProxyFallback(proxies, { capBytes: 1_000_000, gdeltShare: 0.5, now: () => now });
    const fetchVia = pool.wrap(f.impl);
    expect((await fetchVia("https://wikimedia.org/a")).status).toBe(200);
    // One answer and its overhead leave no room in Wikipedia's 150 KB for a second, from either of its hosts.
    expect((await fetchVia("https://en.wikipedia.org/b")).status).toBe(429);
    // Bluesky's budget and GDELT's are their own.
    expect((await fetchVia("https://api.bsky.app/x")).status).toBe(200);
    expect(pool.lanes(f.impl).every((l) => l.ready())).toBe(true);
    const s = pool.stats;
    expect(s).toMatchObject({ month: "2026-10", requests: 2 });
    expect(s.sources.find((x) => x.source === "wikipedia")).toMatchObject({ requests: 1, capBytes: 150_000, allowedBytes: 150_000 });
    expect(s.bytes).toBeGreaterThan(200_000);
    expect(s.capBytes).toBeLessThanOrEqual(1_000_000);
    now = Date.parse("2026-11-01T00:00:01Z");
    expect(pool.stats).toMatchObject({ month: "2026-11", bytes: 0, requests: 0 });
  });

  test("a budget opens at the month's pace, two days ahead at most, so it lasts the month", async () => {
    let now = Date.parse("2026-11-01T00:00:00Z");
    const f = fakeFetch([[/./, () => new Response("x".repeat(40_000))]]);
    const cap = 3_000_000;
    const pool = new ProxyFallback(proxies, { capBytes: cap, gdeltShare: 1, now: () => now });
    const lane = pool.lanes(f.impl)[0]!;
    const drain = async () => {
      let n = 0;
      while (lane.ready()) {
        await lane.fetch("https://api.gdeltproject.org/api/v2/doc/doc?query=x");
        n++;
      }
      return n;
    };
    const gdelt = () => pool.stats.sources.find((x) => x.source === "gdelt")!;
    expect(pacedShare(now)).toBeCloseTo(FALLBACK_PACE_SLACK_DAYS / 30, 6);
    expect(await drain()).toBeGreaterThan(0);
    expect(gdelt().allowedBytes).toBe(Math.floor((cap * FALLBACK_PACE_SLACK_DAYS) / 30));
    expect(gdelt().bytes).toBeLessThanOrEqual(gdelt().allowedBytes);
    // A day on, a day's share more opens.
    now += 86_400_000;
    expect(await drain()).toBeGreaterThan(0);
    expect(gdelt().bytes).toBeLessThanOrEqual(gdelt().allowedBytes);
    // Two days before the month ends, all of it is open, and never more.
    now = Date.parse("2026-11-29T00:00:00Z");
    await drain();
    expect(gdelt().bytes).toBeLessThanOrEqual(cap);
    expect(gdelt().bytes).toBeGreaterThan(cap - 2 * (40_000 + OVERHEAD_BYTES_PER_REQUEST + 100));
  });

  test("lanes for a paced client send only through their own route, within GDELT's budget", async () => {
    const f = fakeFetch([[/./, () => new Response("x".repeat(40_000))]]);
    const pool = new ProxyFallback(proxies, { capBytes: 200_000, gdeltShare: 0.5, now: lastDay });
    const lanes = pool.lanes(f.impl);
    expect(lanes.map((l) => l.id)).toEqual(["fallback-1", "fallback-2"]);
    expect(lanes.every((l) => l.ready())).toBe(true);
    await lanes[1]!.fetch("https://api.gdeltproject.org/api/v2/doc/doc?query=x", { proxy: "http://elsewhere:1" } as RequestInit);
    expect(proxyOf(f.calls[0]!.init)).toBe(proxies[1]);
    await lanes[1]!.fetch("https://api.gdeltproject.org/api/v2/doc/doc?query=x");
    // About 96 KB of GDELT's 100 KB is spent: a third request would pass it.
    expect(lanes[1]!.ready()).toBe(false);
    expect(pool.stats.requests).toBe(2);
    // Never anything but the keyless hosts.
    await expect(lanes[1]!.fetch("https://lunarcrush.com/api4/public/topics/list/v1")).rejects.toThrow("not a keyless source");
  });

  test("a failing route's error never quotes its credentials", async () => {
    const f = fakeFetch([
      [
        /./,
        (_u, init) => {
          if (proxyOf(init)) throw new Error("connect to http://u:p@px1:1 refused");
          throw new Error("Unable to connect");
        },
      ],
    ]);
    const err = await new ProxyFallback(proxies, { now: lastDay })
      .wrap(f.impl)("https://api.bsky.app/x")
      .catch((e: Error) => e.message);
    expect(err).toContain("Unable to connect");
    expect(err).toContain("px1:1");
    expect(err).not.toContain("u:p@");
  });

  test("usage is saved per month and source in the database, added to, and read back at start", async () => {
    let now = Date.parse("2026-10-20T12:00:00Z");
    const store = pgFallbackUsage(sql);
    const f = fakeFetch([[/./, (_u, init) => (proxyOf(init) ? new Response("x".repeat(1_000)) : answer(429)())]]);
    const a = new ProxyFallback(proxies, { store, now: () => now, flushMs: 60_000 });
    await a.load();
    await a.wrap(f.impl)("https://api.bsky.app/x");
    await a.wrap(f.impl)("https://hn.algolia.com/x");
    await a.lanes(f.impl)[0]!.fetch("https://api.gdeltproject.org/api/v2/doc/doc?query=x");
    await a.flush();
    const b = new ProxyFallback(proxies, { store, now: () => now });
    await b.load();
    expect(b.stats).toEqual(a.stats);
    // Each batch adds to what is stored, never overwrites it.
    await a.wrap(f.impl)("https://api.bsky.app/x");
    await a.flush();
    const c = new ProxyFallback(proxies, { store, now: () => now });
    await c.load();
    expect(c.stats.sources.find((s) => s.source === "bluesky")!.requests).toBe(2);
    expect(c.stats).toEqual(a.stats);
    // Another month starts from zero.
    now = Date.parse("2026-11-02T00:00:00Z");
    const d = new ProxyFallback(proxies, { store, now: () => now });
    await d.load();
    expect(d.stats).toMatchObject({ month: "2026-11", bytes: 0, requests: 0 });
    const rows = await sql<Array<{ month: string; source: string; requests: number }>>`SELECT month, source, requests FROM proxy_usage ORDER BY month, source`;
    expect(rows.map((r) => [r.month, r.source, r.requests])).toEqual([
      ["2026-10", "bluesky", 2],
      ["2026-10", "gdelt", 1],
      ["2026-10", "hn", 1],
    ]);
  });

  test("a batch the database refused is kept and written with the next, and batches go out on their own", async () => {
    let fail = true;
    const written: UsageRow[][] = [];
    const store: FallbackUsageStore = {
      load: async () => [],
      add: async (rows) => {
        if (fail) throw new Error("database down");
        written.push([...rows]);
      },
    };
    const f = fakeFetch([[/./, (_u, init) => (proxyOf(init) ? answer(200)() : answer(429)())]]);
    const pool = new ProxyFallback(proxies, { store, now: lastDay, flushMs: 60_000 });
    await pool.wrap(f.impl)("https://api.bsky.app/x");
    await expect(pool.flush()).rejects.toThrow("database down");
    await pool.wrap(f.impl)("https://api.bsky.app/x");
    fail = false;
    await pool.flush();
    const bluesky = pool.stats.sources.find((s) => s.source === "bluesky")!;
    expect(written).toEqual([[{ month: "2026-10", source: "bluesky", bytes: bluesky.bytes, requests: 2 }]]);
    // Without a call to flush, a batch is written shortly after the usage changes.
    const errors: Error[] = [];
    const soon = new ProxyFallback(proxies, { store, now: lastDay, flushMs: 5, onError: (e) => errors.push(e) });
    await soon.wrap(f.impl)("https://hn.algolia.com/x");
    await Bun.sleep(40);
    expect(written.at(-1)).toMatchObject([{ source: "hn", requests: 1 }]);
    expect(errors).toEqual([]);
  });

  test("with no routes configured nothing changes: the direct answer or error as it was, no lanes, nothing booked", async () => {
    const boom = new Error("Unable to connect");
    const f = fakeFetch([
      [
        /api\.bsky\.app/,
        () => {
          throw boom;
        },
      ],
      [/hn\.algolia\.com/, () => new Response("busy", { status: 503 })],
    ]);
    const writes: unknown[] = [];
    const pool = new ProxyFallback([], { store: { load: async () => [], add: async (rows) => void writes.push(rows) }, now: lastDay, flushMs: 1 });
    await pool.load();
    const fetchVia = pool.wrap(f.impl);
    await expect(fetchVia("https://api.bsky.app/xrpc/x")).rejects.toBe(boom);
    const res = await fetchVia("https://hn.algolia.com/api/v1/search_by_date");
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("busy");
    expect(pool.lanes(f.impl)).toEqual([]);
    expect(f.calls).toHaveLength(2);
    await Bun.sleep(10);
    expect(writes).toEqual([]);
    expect(pool.stats).toMatchObject({ bytes: 0, requests: 0 });
    expect(pool.restingRoutes()).toEqual([]);
    // GDELT keeps its direct lane alone.
    const g = new Gdelt(f.impl, async () => {}, lastDay, { lanes: [{ id: "direct", fetch: async () => json({ timeline: [{ data: [{ value: 3 }] }] }) }, ...pool.lanes(f.impl)] });
    expect(g.available).toBe(true);
    expect(await g.articles(["Starlink"])).toBe(3);
  });
});
