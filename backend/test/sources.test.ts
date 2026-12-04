import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { KeyRing } from "../src/budget";
import type { Sql } from "../src/db";
import { GDELT_FIRST_REST_MS, GDELT_FIRST_SOURCE_REST_MS, GDELT_MAX_GAP_MS, GDELT_MAX_REST_MS, Gdelt, GdeltEmpty, gdeltDate, gdeltQuery, gdeltSourceStrikes, parseTimeline } from "../src/sources/gdelt";
import { Lunarcrush, LunarcrushLocked, LunarcrushNoReading, LunarcrushResting, LUNARCRUSH_FIRST_BACKOFF_MS, LUNARCRUSH_KEY_REST_MS } from "../src/sources/lunarcrush";
import { CallPacer } from "../src/sources/pacer";
import { Nansen, netflowBody, parseNetflow } from "../src/sources/nansen";
import { BudgetError } from "../src/sources/http";
import { hasContact, Wikipedia } from "../src/sources/wikipedia";
import { fakeFetch, json, testDb } from "./helpers";

let sql: Sql;
beforeAll(async () => {
  sql = await testDb();
});
afterAll(async () => {
  await sql.end();
});
const day = () => new Date("2026-10-10T12:00:00Z");

describe("LunarCrush", () => {
  const H = 3_600;
  const to = 1_796_342_400;
  const from = to - 24 * H;
  const series = (topic: string, perHour: number, answered = topic) => ({ config: { topic: answered }, data: Array.from({ length: 24 }, (_, h) => ({ time: from + h * H, contributors_created: perHour, posts_created: perHour + 1 })) });
  const allowance = (remaining: number, resetSec = to + 86_400) => ({ "x-rate-limit-day": "1000", "x-rate-limit-day-remaining": String(remaining), "x-rate-limit-day-reset": String(resetSec) });
  const clock = () => {
    const c = { t: to * 1000 + 2 * H * 1000 };
    return { c, now: () => c.t };
  };
  const make = (f: ReturnType<typeof fakeFetch>, now: () => number, reserve = 100) =>
    new Lunarcrush("k".repeat(40), f.impl, { reserve, now, pacer: new CallPacer("lunarcrush", { minGapMs: 0, maxGapMs: 0, keyGapMs: 0, keyJitter: 0 }, now) });

  test("sums distinct creators over the window with the key as a bearer token, and reads the account's calls left", async () => {
    const { now } = clock();
    const f = fakeFetch([[/time-series/, () => json(series("gta 6", 10), 200, allowance(640))]]);
    const lc = make(f, now);
    expect(await lc.creators("gta 6", from, to)).toBe(240);
    expect((f.calls[0]!.init?.headers as Record<string, string>).authorization).toBe(`Bearer ${"k".repeat(40)}`);
    expect(new URL(f.calls[0]!.url).pathname).toBe("/api4/public/topic/gta%206/time-series/v1");
    expect(lc.status()).toMatchObject({ remaining: 640, dayLimit: 1000, calls: { ok: 1, refused: 0, failed: 0 }, resting: null });
  });

  test("stops at the reserve until LunarCrush's day resets, leaving those calls to the signers and the radar", async () => {
    const { c, now } = clock();
    const reset = Math.floor(now() / 1000) + 600;
    const f = fakeFetch([[/time-series/, () => json(series("gta 6", 1), 200, allowance(100, reset))]]);
    const lc = make(f, now, 100);
    await lc.creators("gta 6", from, to);
    expect(lc.available).toBe(false);
    await expect(lc.creators("gta 6", from, to)).rejects.toBeInstanceOf(LunarcrushResting);
    expect(f.calls).toHaveLength(1);
    expect(lc.status().resting?.reason).toContain("reserve");
    c.t = reset * 1000 + 1;
    expect(lc.available).toBe(true);
  });

  test("a 429 rests the client with a backoff that doubles, and an answer resets it", async () => {
    const { c, now } = clock();
    let refuse = true;
    const f = fakeFetch([[/time-series/, () => (refuse ? new Response("Too Many Requests", { status: 429 }) : json(series("gta 6", 1), 200, allowance(900)))]]);
    const lc = make(f, now);
    await expect(lc.creators("gta 6", from, to)).rejects.toThrow("429");
    expect(lc.status().resting!.until - c.t).toBe(LUNARCRUSH_FIRST_BACKOFF_MS);
    c.t += LUNARCRUSH_FIRST_BACKOFF_MS;
    await expect(lc.creators("gta 6", from, to)).rejects.toThrow("429");
    expect(lc.status().resting!.until - c.t).toBe(2 * LUNARCRUSH_FIRST_BACKOFF_MS);
    c.t += 2 * LUNARCRUSH_FIRST_BACKOFF_MS;
    refuse = false;
    expect(await lc.creators("gta 6", from, to)).toBe(24);
    expect(lc.status().calls).toEqual({ ok: 1, refused: 2, failed: 0 });
  });

  test("a refused key rests an hour; a topic that needs a paid plan sits out a day while other topics go on", async () => {
    const { c, now } = clock();
    const f = fakeFetch([
      [/bella%20ramsey/, () => json({ error: "You must have an active Individual or higher subscription to use this endpoint." }, 402)],
      [/time-series/, () => json(series("gta 6", 2), 200, allowance(900))],
    ]);
    const lc = make(f, now);
    await expect(lc.creators("bella ramsey", from, to)).rejects.toBeInstanceOf(LunarcrushLocked);
    expect(lc.skips("bella ramsey")).toBe(true);
    await expect(lc.creators("bella ramsey", from, to)).rejects.toBeInstanceOf(LunarcrushLocked);
    expect(f.calls).toHaveLength(1);
    expect(await lc.creators("gta 6", from, to)).toBe(48);
    expect(lc.status().locked.map((x) => x.topic)).toEqual(["bella ramsey"]);

    const refused = make(fakeFetch([[/./, () => json({ error: "Unauthorized" }, 401)]]), now);
    await expect(refused.creators("gta 6", from, to)).rejects.toThrow("401");
    expect(refused.status().resting?.reason).toContain("the key was refused (HTTP 401)");
    expect(refused.status().resting?.until).toBe(c.t + LUNARCRUSH_KEY_REST_MS);
  });

  test("a topic answered under another name is no reading, never zero, and is not asked again for hours", async () => {
    const { now } = clock();
    const f = fakeFetch([[/time-series/, () => json(series("jensen huang", 1, "$huang"), 200, allowance(900))]]);
    const lc = make(f, now);
    await expect(lc.creators("jensen huang", from, to)).rejects.toBeInstanceOf(LunarcrushNoReading);
    expect(lc.skips("jensen huang")).toBe(true);
    expect(lc.status().noData[0]).toMatchObject({ topic: "jensen huang" });
  });

  test("several keys: each call goes through the key with the most calls left, and the reserve counts them all", async () => {
    const { now } = clock();
    const left: Record<string, number> = { ["a".repeat(40)]: 500, ["b".repeat(40)]: 900, ["c".repeat(40)]: 700 };
    const used: string[] = [];
    const f = fakeFetch([
      [
        /time-series/,
        (_u, init) => {
          const key = ((init?.headers as Record<string, string>).authorization ?? "").replace("Bearer ", "");
          used.push(key[0]!);
          left[key]! -= 1;
          return json(series("gta 6", 1), 200, allowance(left[key]!));
        },
      ],
    ]);
    const lc = new Lunarcrush(Object.keys(left), f.impl, { reserve: 100, now, pacer: new CallPacer("lunarcrush", { minGapMs: 0, maxGapMs: 0, keyGapMs: 0, keyJitter: 0 }, now) });
    // Unread keys go first, to learn their allowance; then the one with the most left.
    for (let i = 0; i < 5; i++) await lc.creators("gta 6", from, to);
    expect(used).toEqual(["a", "b", "c", "b", "b"]);
    expect(lc.status().remaining).toBe(499 + 897 + 699);
    expect(lc.status().keys.map((k) => k.key)).toEqual(["...aaaa", "...bbbb", "...cccc"]);
    expect(JSON.stringify(lc.status())).not.toContain("a".repeat(40));
  });

  test("several keys: a key whose plan does not cover the endpoint sits out a day, a topic every key is refused sits out, and a rate-limited key passes the call on", async () => {
    const { now } = clock();
    const free = "f".repeat(40);
    const paid = "p".repeat(40);
    const f = fakeFetch([
      [
        /time-series/,
        (url, init) => {
          const key = ((init?.headers as Record<string, string>).authorization ?? "").replace("Bearer ", "");
          if (url.includes("bella%20ramsey") || key === free) return json({ error: "You must have an active Individual or higher subscription to use this endpoint." }, 402, allowance(99));
          return json(series("gta 6", 1), 200, allowance(800));
        },
      ],
    ]);
    const lc = new Lunarcrush([free, paid], f.impl, { now, pacer: new CallPacer("lunarcrush", { minGapMs: 0, maxGapMs: 0, keyGapMs: 0, keyJitter: 0 }, now) });
    expect(await lc.creators("gta 6", from, to)).toBe(24);
    // The free key was refused what the paid one answered: its plan is the limit, so it sits out.
    expect(lc.status().keys[0]!.out?.reason).toContain("plan");
    await lc.creators("gta 6", from, to);
    expect(f.calls.filter((c) => ((c.init?.headers as Record<string, string>).authorization ?? "").endsWith(free))).toHaveLength(1);
    // Every usable key refused this topic: the topic needs a paid plan.
    await expect(lc.creators("bella ramsey", from, to)).rejects.toBeInstanceOf(LunarcrushLocked);
    expect(lc.skips("bella ramsey")).toBe(true);

    let limited = true;
    const g = fakeFetch([
      [
        /time-series/,
        (_u, init) => {
          const key = ((init?.headers as Record<string, string>).authorization ?? "").replace("Bearer ", "");
          if (key === free && limited) return new Response("Too Many Requests", { status: 429 });
          return json(series("gta 6", 1), 200, allowance(key === free ? 900 : 100));
        },
      ],
    ]);
    const two = new Lunarcrush([free, paid], g.impl, { reserve: 0, now, pacer: new CallPacer("lunarcrush", { minGapMs: 0, maxGapMs: 0, keyGapMs: 0, keyJitter: 0 }, now) });
    expect(await two.creators("gta 6", from, to)).toBe(24);
    expect(two.status().keys[0]!.out?.reason).toContain("429");
    limited = false;
  });

  test("reads the trending list, keeping only well-formed topics", async () => {
    const { now } = clock();
    const f = fakeFetch([
      [
        /topics\/list/,
        () =>
          json({
            data: [
              { topic: "gta 6", title: "GTA 6", topic_rank: 2, topic_rank_1h_previous: 9, topic_rank_24h_previous: 30, num_contributors: 20_656, num_posts: 23_475, interactions_24h: 9e6 },
              { topic: "Bad Topic!", title: "x", topic_rank: 3 },
              { topic: "warren buffett", title: "Warren Buffett", topic_rank: 1, num_contributors: 7_555, num_posts: 8_163, interactions_24h: 1e6 },
            ],
          }),
      ],
    ]);
    const out = await make(f, now).trending();
    expect(out.map((t) => t.topic)).toEqual(["warren buffett", "gta 6"]);
    expect(out[1]).toMatchObject({ title: "GTA 6", rank: 2, rankHourAgo: 9, contributors: 20_656 });
  });
});

describe("Nansen", () => {
  test("sums flows per ticker across chains", () => {
    const flows = parseNetflow({
      data: [
        { token_symbol: "eth", net_flow_24h_usd: 100 },
        { token_symbol: "ETH", net_flow_24h_usd: -40 },
        { token_symbol: "STRK", net_flow_24h_usd: 5 },
        { token_symbol: "WBTC", net_flow_24h_usd: 7 },
        { token_symbol: "cbBTC", net_flow_24h_usd: 3 },
        { token_symbol: "BAD", net_flow_24h_usd: "x" },
      ],
    });
    expect([...flows]).toEqual([
      ["ETH", 60],
      ["STRK", 5],
      ["BTC", 10],
    ]);
  });

  test("asks for the most-traded tokens without a ticker filter", () => {
    const body = netflowBody(["all"]);
    expect(body.filters).not.toHaveProperty("token_address");
    expect(body.pagination.per_page).toBe(1000);
  });

  test("rests a key whose reported balance cannot pay for another call", async () => {
    const ring = new KeyRing(sql, "nansen-a", ["n1", "n2"], { daily: 10 }, day);
    const f = fakeFetch([[/netflow/, () => json({ data: [] }, 200, { "x-nansen-credits-remaining": "3" })]]);
    const nansen = new Nansen(ring, "https://api.nansen.ai", ["all"], f.impl);
    await nansen.netflow();
    const first = (f.calls[0]!.init?.headers as Record<string, string>).apikey;
    await nansen.netflow();
    expect((f.calls[1]!.init?.headers as Record<string, string>).apikey).not.toBe(first);
    await expect(nansen.netflow()).rejects.toBeInstanceOf(BudgetError);
  });

  test("benches a key Nansen rejects and one out of quota, and carries on with the rest", async () => {
    const ring = new KeyRing(sql, "nansen-b", ["dead", "broke", "live"], { daily: 100 }, day);
    const f = fakeFetch([
      [
        /netflow/,
        (_u, init) => {
          const key = (init?.headers as Record<string, string>).apikey;
          if (key === "dead") return json({ message: "Invalid API key" }, 401);
          if (key === "broke") return json({ message: "Insufficient credits" }, 402);
          return json({ data: [{ token_symbol: "ETH", net_flow_24h_usd: 1 }] });
        },
      ],
    ]);
    const nansen = new Nansen(ring, "https://api.nansen.ai", ["all"], f.impl);
    for (let i = 0; i < 4; i++) expect([...(await nansen.netflow())]).toEqual([["ETH", 1]]);
    const asked = f.calls.map((c) => (c.init?.headers as Record<string, string>).apikey);
    expect(asked.filter((k) => k === "dead")).toHaveLength(1);
    expect(asked.filter((k) => k === "broke")).toHaveLength(1);
  });
});

describe("GDELT", () => {
  const timeline = (values: number[], norms?: number[], start = Date.UTC(2026, 9, 12, 4, 15) / 1000) => ({
    timeline: [
      {
        series: "Article Count",
        data: values.map((value, i) => {
          const d = new Date((start + i * 900) * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
          return norms ? { date: d, value, norm: norms[i] } : { date: d, value };
        }),
      },
    ],
  });
  const ok = () => json({ timeline: [{ data: [{ value: 1 }] }] });
  const plea = () => new Response("Please limit requests to one every 5 seconds", { status: 429 });
  const clock = () => {
    const c = { t: 1_000_000, waits: [] as number[] };
    return { c, sleep: async (ms: number) => void (c.waits.push(ms), (c.t += ms)), now: () => c.t };
  };

  test("builds an OR query of news-worthy keywords", () => {
    expect(gdeltQuery(["$STRK", "Starknet"])).toBe("Starknet");
    expect(gdeltQuery(["SpaceX spectrum", "Starlink", "Starlink", "AI"])).toBe('("SpaceX spectrum" OR Starlink)');
    expect(gdeltQuery(["$BTC", "BT"])).toBeNull();
  });

  test("sums the timeline, and never turns an empty or stale answer into zero", () => {
    expect(parseTimeline('{"timeline":[{"series":"Article Count","data":[{"value":3},{"value":4},{"value":"x"}]}]}')).toBe(7);
    const at = Date.UTC(2026, 9, 12, 5, 0) / 1000;
    expect(parseTimeline(JSON.stringify(timeline([1, 0, 2], [500, 480, 510])), at)).toBe(3);
    // A day where nothing matched, while GDELT kept monitoring, is a real zero.
    expect(parseTimeline(JSON.stringify(timeline([0, 0, 0], [500, 480, 510])), at)).toBe(0);
    expect(() => parseTimeline("{}")).toThrow(GdeltEmpty);
    expect(() => parseTimeline('{"timeline":[]}')).toThrow(GdeltEmpty);
    // GDELT's index monitored nothing all day, or stopped hours before the window ends.
    expect(() => parseTimeline(JSON.stringify(timeline([0, 0, 0], [0, 0, 0])), at)).toThrow("no articles monitored");
    const behind = timeline(Array(40).fill(0), [300, 300, ...Array(38).fill(0)]);
    expect(() => parseTimeline(JSON.stringify(behind), at + 10 * 3600)).toThrow("behind");
    expect(() => parseTimeline("Please limit requests")).toThrow("Please limit");
    // A timeline that ends days ago: GDELT's index stopped there.
    expect(parseTimeline(JSON.stringify(timeline([1, 2], [9, 9])), at)).toBe(3);
    expect(() => parseTimeline(JSON.stringify(timeline([1, 2], [9, 9])), at + 3 * 86_400)).toThrow("behind");
    expect(gdeltDate("20261013T041500Z")).toBe(Date.UTC(2026, 9, 13, 4, 15) / 1000);
  });

  test("paces one request at a time, a jittered 6 to 10 s after the previous answer ended", async () => {
    const { c, sleep, now } = clock();
    const f = fakeFetch([[/gdeltproject/, ok]]);
    const jitter = [0, 0.5, 0.999];
    const starts: number[] = [];
    const g = new Gdelt(
      async (input, init) => {
        starts.push(c.t);
        c.t += 20_000; // a slow answer
        return f.impl(input, init);
      },
      sleep,
      now,
      { random: () => jitter.shift() ?? 0 },
    );
    await Promise.all([g.articles(["Starlink"]), g.articles(["Starlink"]), g.articles(["Starlink"])]);
    expect(c.waits).toEqual([6_000, 8_000]);
    // Concurrent callers never overlap: each start is at least 26 s after the one before.
    expect(starts[1]! - starts[0]!).toBe(26_000);
    expect(starts[2]! - starts[1]!).toBe(28_000);
  });

  test("rests after a 429 for its Retry-After or a backoff that doubles to an hour, and a reading resets it", async () => {
    const { c, sleep, now } = clock();
    let answer: () => Response = () => new Response("slow down", { status: 429, headers: { "retry-after": "600" } });
    const g = new Gdelt(async () => answer(), sleep, now, { random: () => 0 });
    await expect(g.articles(["Starlink"])).rejects.toThrow("429");
    expect(g.available).toBe(false);
    await expect(g.articles(["Starlink"])).rejects.toThrow("resting");
    c.t += 599_000;
    expect(g.available).toBe(false);
    c.t += 1_001;
    answer = plea;
    await expect(g.articles(["Starlink"])).rejects.toThrow("429");
    // The backoff doubled to 4 minutes underneath the longer Retry-After.
    c.t += GDELT_FIRST_REST_MS * 2 - 1;
    expect(g.available).toBe(false);
    c.t += 1;
    expect(g.available).toBe(true);
    answer = ok;
    expect(await g.articles(["Starlink"])).toBe(1);
    answer = plea;
    await expect(g.articles(["Starlink"])).rejects.toThrow("429");
    c.t += GDELT_FIRST_REST_MS;
    expect(g.available).toBe(true);
    // The backoff never passes an hour.
    for (let i = 0; i < 10; i++) {
      await expect(g.articles(["Starlink"])).rejects.toThrow("429");
      c.t = g.restingUntil;
    }
    await expect(g.articles(["Starlink"])).rejects.toThrow("429");
    expect(g.restingUntil - c.t).toBeLessThanOrEqual(GDELT_MAX_REST_MS + GDELT_MAX_GAP_MS);
    expect(g.counts.refused).toBe(14);
  });

  test("treats GDELT's plain-text plea with a 200 as a throttle", async () => {
    const { sleep, now } = clock();
    const g = new Gdelt(async () => new Response("Please limit requests to one every 5 seconds", { status: 200 }), sleep, now);
    await expect(g.articles(["Starlink"])).rejects.toThrow("429");
    expect(g.available).toBe(false);
  });

  test("an empty answer is no reading, and empty answers in a row rest the lane", async () => {
    const { c, sleep, now } = clock();
    let answer = () => json({});
    const g = new Gdelt(async () => answer(), sleep, now, { random: () => 0 });
    expect(await g.articles(["Starlink"])).toBeNull();
    expect(g.available).toBe(true);
    expect(await g.articles(["Starlink"])).toBeNull();
    expect(g.available).toBe(false);
    c.t += GDELT_FIRST_REST_MS + 1;
    answer = ok;
    expect(await g.articles(["Starlink"])).toBe(1);
    answer = () => json({});
    expect(await g.articles(["Starlink"])).toBeNull();
    expect(g.available).toBe(true);
  });

  test("keeps to the first lane, takes the others in turn while it rests, and skips lanes that are not ready", async () => {
    const { c, sleep, now } = clock();
    const used: string[] = [];
    const refuse = new Set<string>(["direct"]);
    const lane = (id: string, ready = () => true) => ({
      id,
      ready,
      fetch: async () => {
        used.push(id);
        return refuse.has(id) ? plea() : ok();
      },
    });
    let bReady = false;
    const g = new Gdelt(undefined, sleep, now, { random: () => 0, lanes: [lane("direct"), lane("a"), lane("b", () => bReady), lane("c")] });
    await expect(g.articles(["Starlink"])).rejects.toThrow("429");
    for (let i = 0; i < 3; i++) await g.articles(["Starlink"]);
    bReady = true;
    for (let i = 0; i < 3; i++) await g.articles(["Starlink"]);
    expect(used).toEqual(["direct", "a", "c", "a", "b", "c", "a"]);
    // Back on the first lane once its rest is over.
    c.t += GDELT_FIRST_REST_MS;
    refuse.clear();
    await g.articles(["Starlink"]);
    expect(used.at(-1)).toBe("direct");
    // Refused on three lanes in a row, GDELT itself is shedding load: the whole source rests.
    refuse.add("direct").add("a").add("b").add("c");
    const before = used.length;
    for (let i = 0; i < 3; i++) await expect(g.articles(["Starlink"])).rejects.toThrow("429");
    expect(new Set(used.slice(before))).toEqual(new Set(["direct", "b", "c"]));
    expect(g.available).toBe(false);
    await expect(g.articles(["Starlink"])).rejects.toThrow("resting");
    expect(used.length).toBe(before + 3);
    expect(g.restingUntil - c.t).toBe(GDELT_FIRST_SOURCE_REST_MS);
    c.t += GDELT_FIRST_SOURCE_REST_MS;
    expect(g.available).toBe(true);
    // A reading ends the streak; until then each further streak rests the source twice as long.
    for (let i = 0; i < 3; i++) await expect(g.articles(["Starlink"])).rejects.toThrow("429");
    expect(g.restingUntil - c.t).toBeGreaterThanOrEqual(GDELT_FIRST_SOURCE_REST_MS * 2 - GDELT_MAX_GAP_MS * 3);
  });
  test("with many lanes, refusals on fewer than half of them leave the source going, so a throttled shared address does not stop the others", async () => {
    const { sleep, now } = clock();
    const used: string[] = [];
    const lane = (id: string) => ({
      id,
      fetch: async () => {
        used.push(id);
        return id === "l4" ? ok() : plea();
      },
    });
    const lanes = ["direct", ...Array.from({ length: 10 }, (_, i) => `l${i + 1}`)].map(lane);
    expect(gdeltSourceStrikes(lanes.length)).toBe(6);
    expect(gdeltSourceStrikes(4)).toBe(3);
    const g = new Gdelt(undefined, sleep, now, { random: () => 0, lanes });
    // Four addresses refuse in a row (three would have rested the source with the old rule); the fifth answers.
    const outcomes: string[] = [];
    for (let i = 0; i < 5; i++) outcomes.push(await g.articles(["Starlink"]).then(() => "ok", (e: Error) => (e.message.includes("429") ? "429" : e.message)));
    expect(outcomes).toEqual(["429", "429", "429", "429", "ok"]);
    expect(used).toEqual(["direct", "l1", "l2", "l3", "l4"]);
    expect(g.available).toBe(true);
  });
  test("a lane that fails (no answer, a timeout, a 403 or a 5xx) rests without a strike against the source, and the next request takes another lane", async () => {
    const { c, sleep, now } = clock();
    const used: string[] = [];
    let direct: () => Response | Promise<Response> = () => {
      throw new Error("Unable to connect");
    };
    const lane = (id: string, answer: () => Response | Promise<Response>) => ({
      id,
      fetch: async () => {
        used.push(id);
        return answer();
      },
    });
    const g = new Gdelt(undefined, sleep, now, { random: () => 0, lanes: [lane("direct", () => direct()), lane("a", ok), lane("b", ok)] });
    await expect(g.articles(["Starlink"])).rejects.toThrow("Unable to connect");
    // The direct lane rests; the source does not, so the next request goes through another lane at once.
    expect(g.available).toBe(true);
    expect(await g.articles(["Starlink"])).toBe(1);
    expect(used).toEqual(["direct", "a"]);
    expect(g.counts).toMatchObject({ failed: 1, refused: 0, readings: 1 });
    // A timeout, a block and a server error each rest the lane that got them, never the whole source.
    for (const answer of [
      () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
      () => new Response("Forbidden", { status: 403 }),
      () => new Response("", { status: 503 }),
    ]) {
      c.t += GDELT_MAX_REST_MS;
      direct = answer;
      await expect(g.articles(["Starlink"])).rejects.toThrow();
      expect(used.at(-1)).toBe("direct");
      expect(await g.articles(["Starlink"])).toBe(1);
      expect(used.at(-1)).not.toBe("direct");
    }
    expect(g.counts).toMatchObject({ failed: 4, refused: 0 });
    // A request GDELT itself turned down for its content (a 400) rests nothing.
    c.t += GDELT_MAX_REST_MS;
    direct = () => new Response("bad query", { status: 400 });
    await expect(g.articles(["Starlink"])).rejects.toThrow("400");
    await expect(g.articles(["Starlink"])).rejects.toThrow("400");
    expect(used.slice(-2)).toEqual(["direct", "direct"]);
  });

  test("is unavailable while no lane can send, resting or not ready, and never says it rests until a time already past", async () => {
    const { c, sleep, now } = clock();
    let fallbackReady = false;
    let fallback = ok;
    let fetched = 0;
    const g = new Gdelt(undefined, sleep, now, {
      random: () => 0,
      lanes: [
        {
          id: "direct",
          fetch: async () => {
            fetched++;
            throw new Error("timed out");
          },
        },
        { id: "fallback-1", ready: () => fallbackReady, fetch: async () => (fetched++, fallback()) },
      ],
    });
    expect(g.available).toBe(true);
    await expect(g.articles(["Starlink"])).rejects.toThrow("timed out");
    // The direct lane rests and the only route has no budget left (or rests).
    expect(g.available).toBe(false);
    expect(g.restingUntil).toBeGreaterThanOrEqual(c.t);
    await expect(g.articles(["Starlink"])).rejects.toThrow("resting");
    expect(fetched).toBe(1);
    fallbackReady = true;
    expect(g.available).toBe(true);
    expect(g.restingUntil).toBe(c.t);
    expect(await g.articles(["Starlink"])).toBe(1);
    // Both lanes resting: the earliest one's end.
    fallback = () => new Response("", { status: 502 });
    await expect(g.articles(["Starlink"])).rejects.toThrow("502");
    expect(g.available).toBe(false);
    expect(g.restingUntil).toBeGreaterThan(c.t);
    c.t = g.restingUntil;
    expect(g.available).toBe(true);
  });
});

describe("Wikipedia", () => {
  test("recognizes a compliant User-Agent", () => {
    expect(hasContact("Bot/1.0 (https://example.org; ops@example.org)")).toBe(true);
    expect(hasContact("Bot/1.0 (ops@example.org)")).toBe(true);
    expect(hasContact("Bot/1.0 (attention index)")).toBe(false);
  });

  test("paces every call under the unidentified limit and honors Retry-After", async () => {
    let t = 0;
    const waits: number[] = [];
    const f = fakeFetch([
      [/per-article\/en\.wikipedia\/all-access\/user\/Starlink\/daily\/2026100900/, () => json({ items: [{ views: 1200 }] })],
      [/per-article.*Missing/, () => json({ title: "Not found." }, 404)],
      [/page\/summary\/Mercury/, () => json({ type: "disambiguation", titles: { canonical: "Mercury" } })],
      [/top\/en\.wikipedia/, () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } })],
    ]);
    const w = new Wikipedia("Bot/1.0 (no contact)", "en.wikipedia", f.impl, {
      sleep: async (ms) => {
        waits.push(ms);
        t += ms;
      },
      now: () => t,
    });
    const yesterday = new Date("2026-10-09T00:00:00Z");
    expect(await w.pageviews("Starlink", yesterday)).toBe(1200);
    expect(await w.pageviews("Missing", yesterday)).toBeNull();
    expect(await w.canonicalTitle("Mercury")).toBeNull();
    await expect(w.topArticles(yesterday)).rejects.toThrow("429");
    await w.pageviews("Starlink", yesterday);
    // 8 a minute: 7.5 s apart, then the 30 s Retry-After.
    expect(waits).toEqual([7_500, 7_500, 7_500, 30_000]);
  });

  test("reads the day before while yesterday is not published, never a zero for it", async () => {
    // Shortly after UTC midnight Wikimedia still answers 404 for the day that just ended.
    const f = fakeFetch([
      [/per-article\/en\.wikipedia\/all-access\/user\/Starlink\/daily\/2026101100/, () => json({ title: "Not found." }, 404)],
      [/per-article\/en\.wikipedia\/all-access\/user\/Starlink\/daily\/2026101000/, () => json({ items: [{ views: 73_306 }] })],
      [/per-article.*Missing/, () => json({ title: "Not found." }, 404)],
    ]);
    const w = new Wikipedia("Bot/1.0 (https://example.org)", "en.wikipedia", f.impl, { sleep: async () => {} });
    const justAfterMidnight = Date.parse("2026-10-12T02:17:00Z");
    const starlink = await w.latestPageviews("Starlink", justAfterMidnight);
    expect(starlink.views).toBe(73_306);
    // The day the count is for, which a signer re-checks.
    expect(starlink.day.toISOString().slice(0, 10)).toBe("2026-10-10");
    expect((await w.latestPageviews("Missing", justAfterMidnight)).views).toBe(0);
  });

  test("drops non-topics from the most-read list", async () => {
    const f = fakeFetch([
      [
        /top\/en\.wikipedia\/all-access\/2026\/10\/09/,
        () =>
          json({
            items: [{ articles: [{ article: "Main_Page", views: 9, rank: 1 }, { article: "Special:Search", views: 8, rank: 2 }, { article: "Deaths_in_2026", views: 7, rank: 3 }, { article: "Starlink", views: 6, rank: 4 }] }],
          }),
      ],
    ]);
    const w = new Wikipedia("Bot/1.0 (https://example.org)", "en.wikipedia", f.impl);
    expect(await w.topArticles(new Date("2026-10-09T00:00:00Z"))).toEqual([{ article: "Starlink", views: 6, rank: 4 }]);
  });
});
