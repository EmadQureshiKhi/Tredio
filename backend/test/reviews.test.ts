import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/ai/evidence";
import { Ai, type Provider } from "../src/ai/providers";
import { reviewRoutes } from "../src/ai/routes";
import type { Sql } from "../src/db";
import { DEFAULT_RADAR, Radar } from "../src/radar";
import { Bluesky } from "../src/sources/bluesky";
import { Wikipedia } from "../src/sources/wikipedia";
import { Store } from "../src/store";
import { MODEL, REQUEST, REQUEST_HASH, RESPONSE, RESPONSE_HASH } from "./fixtures/review";
import { fakeFetch, json, quietLog, testDb } from "./helpers";

/**
 * GET /v1/reviews/:hash serves a stored review with the exact bodies a listing's hashes cover, so
 * anyone can hash the answer's bodies and compare with the trend on chain.
 */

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
  await sql`TRUNCATE ai_reviews CASCADE`;
});

type Served = { requestHash: string; responseHash: string; provider: string; model: string; request: string; response: string; createdAt: string };
const get = (hash: string) => reviewRoutes(store).request(`/reviews/${hash}`);
const REVIEW = { provider: "generativelanguage.googleapis.com", model: MODEL, request: REQUEST, response: RESPONSE };

describe("GET /v1/reviews/:hash", () => {
  test("serves the exact request and response, which hash to what the listing records", async () => {
    const hashes = await store.saveReview(REVIEW);
    expect(hashes).toEqual({ requestHash: REQUEST_HASH, responseHash: RESPONSE_HASH });
    for (const h of [RESPONSE_HASH, RESPONSE_HASH.toUpperCase(), REQUEST_HASH]) {
      const res = await get(h);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Served;
      expect(body).toMatchObject({ requestHash: REQUEST_HASH, responseHash: RESPONSE_HASH, model: MODEL, request: REQUEST, response: RESPONSE });
      // Everything a checker needs is in the answer.
      expect(sha256Hex(body.request)).toBe(body.requestHash);
      expect(sha256Hex(body.response)).toBe(body.responseHash);
      expect(Number.isNaN(Date.parse(body.createdAt))).toBe(false);
    }
    // Saving again is a no-op.
    expect(await store.saveReview(REVIEW)).toEqual(hashes);
    expect((await sql`SELECT count(*)::int AS n FROM ai_reviews`)[0]!.n).toBe(1);
  });

  test("a candidate's two hashes must name a stored review, both or neither", async () => {
    const refused = await sql`INSERT INTO candidates (identifier, display_name, asset_class, source, review_request_hash, review_response_hash) VALUES ('topic:x', 'x', 6, 'manual', ${REQUEST_HASH}, ${RESPONSE_HASH})`.then(
      () => null,
      (e: Error) => e.message,
    );
    expect(refused).toMatch(/foreign key/);
    const half = await sql`INSERT INTO candidates (identifier, display_name, asset_class, source, review_request_hash) VALUES ('topic:y', 'y', 6, 'manual', ${REQUEST_HASH})`.then(
      () => null,
      (e: Error) => e.message,
    );
    expect(half).toMatch(/check/);
  });

  test("answers 400 for a malformed hash and 404 for an unknown one", async () => {
    const bad = await get("not-a-hash");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "bad review hash" });
    const missing = await get("0".repeat(64));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "no such review" });
  });
});

describe("the radar's reviews", () => {
  const signals = () =>
    fakeFetch([
      [/getTrends/, () => json({ trends: [{ topic: "w1", displayName: "World Cup final", postCount: 900, status: "trending", category: "sports" }] })],
      [/pageviews\/top/, () => json({ items: [{ articles: [] }] })],
    ]);

  test("stores the model's request and response, and the proposal carries both hashes", async () => {
    const f = signals();
    const quick = { fetchImpl: f.impl, sleep: async () => {} };
    const item = { index: 0, trend_worthy: true, duplicate_of: null, asset_class: "topic", slug: "world cup final", display_name: "World Cup final", keywords: ["World Cup"], wikipedia_article: null, ticker: null, summary: "s", policy_flags: [], confidence: 0.9 };
    const model: Provider = { name: `generativelanguage.googleapis.com:${MODEL}`, generate: async () => ({ value: { items: [item] }, review: REVIEW }) };
    const radar = new Radar(store, null, new Wikipedia("Bot/1.0 (https://example.org)", "en.wikipedia", f.impl, { sleep: async () => {} }), new Ai([model]), { ...DEFAULT_RADAR, narrativesEvery: 1, autoApproveConfidence: 0.8 }, quietLog, {
      bluesky: new Bluesky("https://api.bsky.app", quick),
    });
    expect((await radar.tick(Date.parse("2026-10-15T12:00:00Z"))).approved).toBe(1);
    const [candidate] = await store.candidates("approved", 10);
    expect(candidate).toMatchObject({ identifier: "topic:world-cup-final", surfacer: null, reviewRequestHash: REQUEST_HASH, reviewResponseHash: RESPONSE_HASH });
    expect(await (await get(candidate!.reviewResponseHash!)).json()).toMatchObject({ request: REQUEST, response: RESPONSE });
  });

  test("without an AI provider the radar still proposes, unreviewed and waiting for a reviewer", async () => {
    await sql`TRUNCATE candidates, radar_signals CASCADE`;
    const f = signals();
    const radar = new Radar(store, null, new Wikipedia("Bot/1.0 (https://example.org)", "en.wikipedia", f.impl, { sleep: async () => {} }), new Ai([]), { ...DEFAULT_RADAR, narrativesEvery: 1, autoApproveConfidence: 0.8 }, quietLog, {
      bluesky: new Bluesky("https://api.bsky.app", { fetchImpl: f.impl, sleep: async () => {} }),
    });
    const report = await radar.tick(Date.parse("2026-10-15T12:00:00Z"));
    expect(report.pending).toBe(1);
    expect(report.skipped.join(" ")).toMatch(/no AI provider/);
    const [candidate] = await store.candidates("pending", 10);
    expect(candidate).toMatchObject({ identifier: "topic:world-cup-final", reviewRequestHash: null, reviewResponseHash: null, confidence: 0 });
  });
});
