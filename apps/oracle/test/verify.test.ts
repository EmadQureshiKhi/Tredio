import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  type BoundTerms,
  boundTerms,
  cappedShares,
  fadeFactor,
  METHOD_HELD as METHOD_NOW,
  BLUESKY_AUTHORS_FROM_SEC,
  BLUESKY_TAG_WORDS_FROM_SEC,
  METHOD as METHOD_AUTHORS,
  METHOD_LUNARCRUSH,
  measure as measureAt,
  type Reading,
  type Readings,
  type RegistryView,
  refBinding,
  reportBytes,
  reviewedTerms,
  spellsSlug,
  termsToMeasure,
  toIndexUnits,
  unitsToPoints, type Method
} from "@tredio/sdk";
import { refusedItemsOf } from "../src/oracle";
import { rawOf } from "./registry-slots";
import {
  INDEX_TOLERANCE_POINTS,
  keyFingerprint,
  LUNARCRUSH_MAX_ATTEMPTS,
  LUNARCRUSH_REFUSED_RETRY_MS,
  LUNARCRUSH_RETRY_MS,
  MAX_UNVERIFIED_SHARE,
  RECOUNT_AFTER_MS,
  RECOUNT_EVERY_MS,
  retryAfterMs,
  Verifier,
  verifyProposal,
} from "../src/verify";

const NOW = 1_796_325_000;
const DAY = 86_400;
/** The method in force, as if readings had been held since a day before these tests' clock: these tests are about the method, not the switch to it. */
const METHOD: Method = { ...METHOD_NOW, transition: null, heldFromSec: NOW - DAY };
/** The method before readings were held (their weight faded over the last quarter of each window), kept so its reports can be recomputed. */
const FADING: Method = { ...METHOD_LUNARCRUSH, transition: null };
/** The trends in these tests were listed a day before their clock, before any wider scale. */
const LISTED = NOW - DAY;
const measure = (readings: Readings, crypto: boolean, observedAt: number, m: Method = METHOD) => measureAt(readings, crypto, observedAt, LISTED, m);
/** The method with GDELT weighed as before it left the blend: how a signer counts any source in the blend, with GDELT standing in. */
const WITH_GDELT: Method = { ...METHOD, gdelt: { ...METHOD.gdelt, weight: 0.15 } };

const at = (value: number, ageSec = 600, ref?: Record<string, unknown>): Reading => ({ value, windowSec: DAY, observedAt: NOW - ageSec, ...(ref ? { ref } : {}) });
/** A keyword reading with the ref the collector records: its keywords and the day ending at its time. */
const kw = (value: number, keywords: string[], ageSec = 600): Reading => at(value, ageSec, { keywords, from: NOW - ageSec - DAY, to: NOW - ageSec });
/** A Wikipedia reading: the views of a whole UTC day, stamped at the day's end. */
const dayEnd = Math.floor(NOW / DAY) * DAY;
const wiki = (value: number, article: string): Reading => ({ value, windowSec: DAY, observedAt: dayEnd, ref: { article, project: "en.wikipedia", from: dayEnd - DAY, to: dayEnd } });
/** A LunarCrush reading: distinct creators over the 24 whole hours that ended at least an hour before NOW. */
const hourEnd = Math.floor((NOW - 3_600) / 3_600) * 3_600;
const lc = (value: number, topic: string): Reading => ({ value, windowSec: DAY, observedAt: hourEnd, ref: { topic, from: hourEnd - DAY, to: hourEnd } });

describe("the method: at least two attention sources", () => {
  test("one attention source measures nothing, whatever rides with it", () => {
    expect(measure({ bluesky: at(2_000) }, false, NOW).points).toBeNull();
    // Hacker News is a boost and Nansen a flow component: neither stands in for a second source.
    expect(measure({ bluesky: at(2_000), hn: at(300) }, false, NOW).points).toBeNull();
    expect(measure({ bluesky: at(2_000), nansen: at(1e6) }, true, NOW).points).toBeNull();
    expect(measure({ bluesky: at(2_000), wikipedia: at(1_000) }, false, NOW).points).not.toBeNull();
    expect(METHOD.minSources).toBe(2);
  });
});

describe("the method: no source carries more than half", () => {
  test("shares are capped at a half and the rest renormalize by weight", () => {
    expect(cappedShares([0.6, 0.25], 0.5)).toEqual([0.5, 0.5]);
    const s = cappedShares([0.6, 0.35, 0.25], 0.5);
    expect(s[0]).toBeCloseTo(0.5);
    expect(s[1]).toBeCloseTo(0.5 * (0.35 / 0.6));
    expect(s[2]).toBeCloseTo(0.5 * (0.25 / 0.6));
    // Under the cap the plain weights hold.
    const plain = cappedShares([0.35, 0.3, 0.25], 0.5);
    expect(plain.map((x) => Math.round(x * 900) / 900)).toEqual([0.35 / 0.9, 0.3 / 0.9, 0.25 / 0.9].map((x) => Math.round(x * 900) / 900));
  });

  test("one busy source cannot carry a quiet trend: a flood on LunarCrush moves the index by half at most", () => {
    const quiet = measure({ lunarcrush: at(0), bluesky: at(0), wikipedia: at(0) }, false, NOW);
    const flooded = measure({ lunarcrush: at(1e6), bluesky: at(0), wikipedia: at(0) }, false, NOW);
    expect(quiet.points).toBe(0);
    expect(flooded.points).toBe(50);
    expect(flooded.shares.lunarcrush).toBeCloseTo(0.5);
  });
});

describe("the method in force: a reading counts until its source sends a newer one", () => {
  test("the index does not move with the clock: the same readings give the same index hours and days later", () => {
    const readings = { lunarcrush: at(3_000), bluesky: at(800), wikipedia: at(20_000), hn: at(40) };
    const now = measure(readings, false, NOW).points!;
    for (const h of [1, 2, 3, 6, 12, 16, 24, 72]) expect(measure(readings, false, NOW + h * 3_600).points).toBe(now);
  });

  test("with exactly two sources the trend keeps measuring past either reading's window", () => {
    const pointsAt = (age: number) => measure({ bluesky: at(1_000, age), wikipedia: at(0) }, false, NOW).points;
    expect(pointsAt(600)).toBe(50);
    expect(pointsAt(METHOD.bluesky.maxAgeSec + 3_600)).toBe(50);
  });

  test("GDELT is out of the blend at any age", () => {
    const base = { bluesky: at(800), wikipedia: at(20_000) };
    expect(measure({ ...base, gdelt: at(3_000) }, false, NOW).points).toBe(measure(base, false, NOW).points);
  });

  test("Hacker News joins only when it lifts the capped mean", () => {
    const base = { bluesky: at(30), wikipedia: at(5_000) };
    const without = measure(base, false, NOW).points!;
    expect(measure({ ...base, hn: at(0) }, false, NOW).points).toBe(without);
    expect(measure({ ...base, hn: at(0) }, false, NOW).sources).not.toContain("hn");
    expect(measure({ ...base, hn: at(300) }, false, NOW).points!).toBeGreaterThan(without);
  });
});

describe("the earlier method: a reading faded out over the last quarter of its window", () => {
  test("full weight until the last quarter, then linear to zero at the window's end", () => {
    expect(fadeFactor(0, 7_200, 0.25)).toBe(1);
    expect(fadeFactor(5_400, 7_200, 0.25)).toBe(1);
    expect(fadeFactor(6_300, 7_200, 0.25)).toBeCloseTo(0.5);
    expect(fadeFactor(7_200, 7_200, 0.25)).toBe(0);
    expect(fadeFactor(7_201, 7_200, 0.25)).toBe(0);
  });

  test("the index moved smoothly as a third source faded out, so the move was known ahead: why readings are held now", () => {
    const base = { bluesky: at(800), wikipedia: at(20_000) };
    const gdeltMax = FADING.gdelt.maxAgeSec;
    const pointsAt = (age: number) => measure({ ...base, gdelt: at(3_000, age) }, false, NOW, FADING).points!;
    const without = measure(base, false, NOW, FADING).points!;
    let last = pointsAt(0);
    for (let age = 0; age <= gdeltMax + 600; age += 300) {
      const p = pointsAt(age);
      expect(Math.abs(p - last)).toBeLessThan(1.5);
      last = p;
    }
    expect(pointsAt(gdeltMax - 1)).toBeCloseTo(without, 1);
    expect(pointsAt(gdeltMax + 1)).toBe(without);
    expect(pointsAt(0) - without).toBeGreaterThan(1.5);
  });

  test("with exactly two sources the cap held both at a half until one expired; the trend then held", () => {
    const pointsAt = (age: number) => measure({ bluesky: at(1_000), gdelt: at(0, age) }, false, NOW, FADING).points;
    expect(pointsAt(0)).toBe(50);
    expect(pointsAt(FADING.gdelt.maxAgeSec - 60)).toBe(50);
    expect(pointsAt(FADING.gdelt.maxAgeSec + 1)).toBeNull();
  });
});

const hex = (s: string) => bytesToHex(sha256(new TextEncoder().encode(s)));
const anthropic = (items: unknown[]) => JSON.stringify({ type: "message", content: [{ type: "thinking", thinking: "" }, { type: "text", text: JSON.stringify({ items }) }] });
const openai = (items: unknown[]) => JSON.stringify({ choices: [{ message: { content: `\`\`\`json\n${JSON.stringify({ items })}\n\`\`\`` } }] });
const DUNE = { index: 1, asset_class: "topic", slug: "dune-part-three", keywords: ["Dune: Part Three", "Dune Part Three", "DunePartThree", "Denis Villeneuve"], wikipedia_article: "Dune:_Part_Three", ticker: null };
const QI = { index: 0, asset_class: "crypto", slug: "qi", keywords: ["$QI", "Quantum Inu"], wikipedia_article: null, ticker: "QI" };
const review = (response: string) => ({ request: '{"model":"m","system":"..."}', response });
const record = (identifier: string, r: { request: string; response: string } | null, asset: string | null = null) => ({
  identifier,
  asset,
  reviewRequestHash: r ? hex(r.request) : null,
  reviewResponseHash: r ? hex(r.response) : null,
});

describe("query terms are bound to the trend's listing", () => {
  test("without a review, keywords and the article must spell the identifier (the live trends of 2026-12-03 all do)", () => {
    const live: Array<[string, string, string | null]> = [
      ["topic:warren-buffett", "Warren Buffett", null],
      ["topic:grand-theft-auto-vi", "Grand Theft Auto VI", "Grand_Theft_Auto_VI"],
      ["topic:star-wars-starfighter", "Star Wars: Starfighter", "Star_Wars:_Starfighter"],
      ["topic:jensen-huang-s-congressional-testimony", "Jensen Huang's Congressional Testimony", null],
      ["topic:2026-spanish-general-election", "2026 Spanish General Election", "2026_Spanish_general_election"],
      ["topic:spotify-wrapped-audio-twins", "Spotify Wrapped Audio Twins", null],
    ];
    for (const [id, keyword, article] of live) {
      const b = boundTerms(record(id, null), null);
      expect(b.basis).toBe("identifier");
      expect(refBinding("bluesky", { keywords: [keyword] }, b)).toBe("ok");
      if (article) expect(refBinding("wikipedia", { article, project: "en.wikipedia" }, b)).toBe("ok");
    }
  });

  test("a coordinator cannot widen the query: other words, a bare word, or another article are refused", () => {
    const b = boundTerms(record("topic:warren-buffett", null), null);
    expect(refBinding("bluesky", { keywords: ["the"] }, b)).toBe("unbound");
    expect(refBinding("bluesky", { keywords: ["Warren Buffett", "the"] }, b)).toBe("unbound");
    // The same words without a space would not be searched as a phrase.
    expect(spellsSlug("Warren-Buffett", "warren-buffett")).toBe(false);
    expect(refBinding("gdelt", { keywords: ["Buffett"] }, b)).toBe("unbound");
    expect(refBinding("wikipedia", { article: "Berkshire_Hathaway", project: "en.wikipedia" }, b)).toBe("unbound");
    expect(refBinding("wikipedia", { article: "Warren_Buffett", project: "de.wikipedia" }, b)).toBe("unbound");
    expect(refBinding("hn", {}, b)).toBe("unbound");
  });

  test("a reviewed trend binds exactly its review's keywords and article, found in a batch answer from either provider", () => {
    for (const body of [anthropic([QI, DUNE]), openai([QI, DUNE])]) {
      const r = review(body);
      const b = boundTerms(record("topic:dune-part-three", r), r);
      expect(b).toMatchObject({ basis: "review", keywords: DUNE.keywords, article: "Dune:_Part_Three" });
      expect(refBinding("bluesky", { keywords: DUNE.keywords }, b)).toBe("ok");
      // Not a subset, not another order, not an extra word.
      expect(refBinding("bluesky", { keywords: DUNE.keywords.slice(0, 2) }, b)).toBe("unbound");
      expect(refBinding("bluesky", { keywords: [...DUNE.keywords].reverse() }, b)).toBe("unbound");
      expect(refBinding("wikipedia", { article: "Dune_(franchise)" }, b)).toBe("unbound");
      // A crypto item binds its cashtag first, as the backend normalizes it.
      expect(reviewedTerms(r, "crypto:qi", "QI")).toEqual({ keywords: ["$QI", "Quantum Inu"], article: null });
    }
  });

  test("a review of several coins binds each coin to its own item, by slug, ticker or the listing's asset (2026-12-04: every coin in a batch matched every other)", () => {
    const ETH = { index: 2, asset_class: "crypto", slug: "eth", keywords: ["$ETH", "Ethereum", "Ether"], wikipedia_article: "Ethereum", ticker: "ETH" };
    const ALGO = { index: 3, asset_class: "crypto", slug: "algo", keywords: ["$ALGO", "Algorand"], wikipedia_article: "Algorand", ticker: "ALGO" };
    const NVDA = { index: 4, asset_class: "equity", slug: "nvidia", keywords: ["$NVDA", "Nvidia"], wikipedia_article: "Nvidia", ticker: "NVDA" };
    const r = review(anthropic([QI, ALGO, ETH, DUNE, NVDA]));
    expect(boundTerms(record("crypto:eth", r, "ETH"), r)).toMatchObject({ basis: "review", keywords: ["$ETH", "Ethereum", "Ether"], article: "Ethereum" });
    expect(boundTerms(record("crypto:algo", r, "ALGO"), r)).toMatchObject({ basis: "review", keywords: ["$ALGO", "Algorand"], article: "Algorand" });
    expect(reviewedTerms(r, "crypto:qi", "QI")).toEqual({ keywords: ["$QI", "Quantum Inu"], article: null });
    // An equity item named by its ticker, though its slug is the company's name.
    expect(reviewedTerms(r, "equity:nvda", null)).toEqual({ keywords: ["$NVDA", "Nvidia"], article: "Nvidia" });
    // A listing whose slug is a name finds its item by the asset it records, in the same class only.
    expect(reviewedTerms(r, "crypto:ethereum", "ETH")).toEqual({ keywords: ["$ETH", "Ethereum", "Ether"], article: "Ethereum" });
    expect(reviewedTerms(r, "equity:ethereum", "ETH")).toBeNull();
    // A coin the review does not name binds nothing.
    expect(reviewedTerms(r, "crypto:doge", "DOGE")).toBeNull();
  });

  test("a review that does not hash to the chain's values, or cannot be read, binds nothing and leaves the readings unverified", () => {
    const r = review(anthropic([DUNE]));
    const onChain = record("topic:dune-part-three", r);
    const forged = boundTerms(onChain, { request: r.request, response: anthropic([{ ...DUNE, keywords: ["the"] }]) });
    expect(forged.basis).toBe("unavailable");
    expect(refBinding("bluesky", { keywords: ["the"] }, forged)).toBe("unknown");
    expect(boundTerms(onChain, "unavailable").basis).toBe("unavailable");
    // A review with no item for this identifier (an admin renamed it) falls back to the identifier.
    const renamed = boundTerms(record("topic:dune-three", r), r);
    expect(renamed.basis).toBe("identifier");
  });

  test("the collector measures with the bound terms; a Nansen reading must name the trend's own ticker", () => {
    const r = review(anthropic([DUNE]));
    expect(termsToMeasure(boundTerms(record("topic:dune-part-three", r), r), { keywords: ["Dune"], article: "Dune" })).toEqual({ keywords: DUNE.keywords, article: "Dune:_Part_Three" });
    expect(termsToMeasure(boundTerms(record("topic:warren-buffett", null), null), { keywords: ["Berkshire Hathaway", "Warren Buffett"], article: "Warren_Buffett" })).toEqual({ keywords: ["Warren Buffett"], article: "Warren_Buffett" });
    expect(termsToMeasure(boundTerms(record("topic:dune-part-three", r), "unavailable"), { keywords: ["Dune"], article: null })).toEqual({ keywords: null, article: null });
    const btc = boundTerms(record("crypto:btc", null, "BTC"), null);
    expect(refBinding("nansen", { ticker: "BTC" }, btc)).toBe("ok");
    expect(refBinding("nansen", { ticker: "ETH" }, btc)).toBe("unbound");
    expect(refBinding("lunarcrush", { topic: "$btc" }, btc)).toBe("ok");
    expect(refBinding("lunarcrush", { topic: "$eth" }, btc)).toBe("unbound");
    expect(refBinding("lunarcrush", { topic: "bitcoin" }, btc)).toBe("unbound");
  });
});

/** A fake of the public APIs: answers by URL, counts requests, and can hang or refuse a source. */
function apis(counts: { bluesky?: number; hn?: number; gdelt?: number; wikipedia?: number; lunarcrush?: number }, opts: { hang?: string[]; refuse?: string[]; remaining?: number; alias?: string } = {}) {
  const calls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const source = url.includes("bsky") ? "bluesky" : url.includes("algolia") ? "hn" : url.includes("gdelt") ? "gdelt" : url.includes("wikimedia") ? "wikipedia" : url.includes("lunarcrush") ? "lunarcrush" : "other";
    if (opts.hang?.includes(source)) return new Promise<Response>(() => {});
    if (opts.refuse?.includes(source)) return new Response("Please limit requests to one every 5 seconds", { status: 429 });
    const n = counts[source as keyof typeof counts] ?? 0;
    if (source === "bluesky") return Response.json({ posts: [], hitsTotal: n });
    if (source === "hn") return Response.json({ hits: [], nbHits: n });
    if (source === "gdelt") return Response.json({ timeline: [{ data: [{ date: "20261203T000000Z", value: n, norm: 100 }] }] });
    if (source === "wikipedia") return Response.json({ items: [{ views: n }] });
    if (source === "lunarcrush") {
      const u = new URL(url);
      const topic = decodeURIComponent(u.pathname.split("/")[4] ?? "");
      const start = Number(u.searchParams.get("start"));
      const end = Number(u.searchParams.get("end"));
      const data = [];
      for (let t = start; t <= end; t += 3_600) data.push({ time: t, contributors_created: t === start ? n : 0, posts_created: 0 });
      const headers = { "x-rate-limit-day-remaining": String(opts.remaining ?? 900), "x-rate-limit-day-reset": String(NOW + DAY) };
      return Response.json({ config: { topic: opts.alias ?? topic }, data }, { headers });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { impl, calls };
}

const quick = { bluesky: 0, hn: 0, gdelt: 0, wikipedia: 0, lunarcrush: 0 };
const GTA: BoundTerms = boundTerms(record("topic:grand-theft-auto-vi", null), null);
const gtaReadings = (bluesky: number, views: number, extra: Readings = {}): Readings => ({
  bluesky: kw(bluesky, ["Grand Theft Auto VI"]),
  wikipedia: wiki(views, "Grand_Theft_Auto_VI"),
  hn: kw(0, ["Grand Theft Auto VI"]),
  ...extra,
});
const item = (readings: Readings, terms = GTA, crypto = false) => ({ readings, crypto, observedAt: NOW, listedAt: LISTED, points: measure(readings, crypto, NOW).points!, terms });
const soon = () => Date.now() + 2_000;

describe("a signer counts the readings again", () => {
  test("counts a held reading past its window, and never a reading the method leaves out (GDELT)", async () => {
    const a = apis({ bluesky: 400, wikipedia: 30_000, gdelt: 900 });
    const v = new Verifier({ fetchImpl: a.impl, spacingMs: quick });
    // Bluesky's reading is ten hours old, past its two-hour window: it is still in the index, so it is counted.
    const readings = gtaReadings(400, 30_000, { bluesky: kw(400, ["Grand Theft Auto VI"], 10 * 3_600), gdelt: kw(900, ["Grand Theft Auto VI"]) });
    const verdict = await v.check(item(readings), METHOD, soon(), NOW);
    expect(verdict.reason).toBeNull();
    expect(verdict.counted.bluesky).toBe(400);
    expect(a.calls.some((u) => u.includes("bsky"))).toBe(true);
    expect(a.calls.some((u) => u.includes("gdelt"))).toBe(false);
  });

  test("signs readings it counts the same, or within the tolerance (a post indexed late)", async () => {
    const v = new Verifier({ fetchImpl: apis({ bluesky: 626, wikipedia: 67_849 }).impl, spacingMs: quick });
    const verdict = await v.check(item(gtaReadings(625, 67_849)), METHOD, soon(), NOW);
    expect(verdict.reason).toBeNull();
    expect(verdict.counted).toEqual({ bluesky: 626, wikipedia: 67_849, hn: 0 });
    expect(verdict.unverifiedShare).toBe(0);
    expect(Math.abs(verdict.ownPoints! - measure(gtaReadings(625, 67_849), false, NOW).points!)).toBeLessThan(INDEX_TOLERANCE_POINTS);
  });

  test("refuses a fabricated reading: the index from its own counts is far from the proposal's", async () => {
    const v = new Verifier({ fetchImpl: apis({ bluesky: 3, wikipedia: 2_000 }).impl, spacingMs: quick });
    const verdict = await v.check(item(gtaReadings(9_000, 2_000)), METHOD, soon(), NOW);
    expect(verdict.reason).toContain("is not within 1 of this signer's");
    expect(verdict.reason).toContain("bluesky 3 (sent 9000)");
  });

  test("refuses a reading over a window that is not the method's, or one ending in the future", async () => {
    const v = new Verifier({ fetchImpl: apis({ bluesky: 50, wikipedia: 2_000 }).impl, spacingMs: quick });
    const month = { ...gtaReadings(50, 2_000), bluesky: at(50, 600, { keywords: ["Grand Theft Auto VI"], from: NOW - 600 - 30 * DAY, to: NOW - 600 }) };
    expect((await v.check(item(month), METHOD, soon(), NOW)).reason).toBe("bluesky reading: its window is not the method's 24 hours");
    const ahead = { ...gtaReadings(50, 2_000), bluesky: { value: 50, windowSec: DAY, observedAt: NOW + 600, ref: { keywords: ["Grand Theft Auto VI"], from: NOW + 600 - DAY, to: NOW + 600 } } };
    expect((await v.check({ ...item(ahead), observedAt: NOW + 700 }, METHOD, soon(), NOW)).reason).toBe("bluesky reading: its window ends in the future");
  });

  test("refuses a reading that searched terms the listing does not bind", async () => {
    const v = new Verifier({ fetchImpl: apis({ bluesky: 50, wikipedia: 2_000 }).impl, spacingMs: quick });
    const broad = { ...gtaReadings(50, 2_000), bluesky: kw(50, ["the"]) };
    expect((await v.check(item(broad), METHOD, soon(), NOW)).reason).toBe("bluesky reading: its terms are not the ones the trend's listing binds");
  });

  test("a source it cannot count is unverified, not a refusal, while it carries no more than half the index", async () => {
    // GDELT refuses this signer's address and it has no LunarCrush key: LunarCrush alone is under the cap.
    const a = apis({ bluesky: 400, wikipedia: 30_000 }, { refuse: ["gdelt"] });
    const v = new Verifier({ fetchImpl: a.impl, spacingMs: quick });
    const readings = gtaReadings(400, 30_000, { lunarcrush: lc(1_871, "grand theft auto vi") });
    const ok = await v.check(item(readings), WITH_GDELT, soon(), NOW);
    expect(ok.reason).toBeNull();
    expect(Object.keys(ok.unverified)).toEqual(["lunarcrush"]);
    expect(ok.unverifiedShare).toBeLessThanOrEqual(MAX_UNVERIFIED_SHARE);
    // LunarCrush and GDELT together carry more than half: not signed.
    const both = gtaReadings(400, 30_000, { lunarcrush: lc(1_871, "grand theft auto vi"), gdelt: kw(900, ["Grand Theft Auto VI"]) });
    const refused = await v.check(item(both), WITH_GDELT, soon(), NOW);
    expect(refused.unverifiedShare).toBeGreaterThan(MAX_UNVERIFIED_SHARE);
    expect(refused.reason).toContain("sources this signer could not count carry");
    expect(refused.reason).toContain("lunarcrush, gdelt");
    // With a LunarCrush key, the same proposal passes: only GDELT is left unverified.
    const keyed = new Verifier({ fetchImpl: apis({ bluesky: 400, wikipedia: 30_000, lunarcrush: 1_871 }, { refuse: ["gdelt"] }).impl, spacingMs: quick, lunarcrushKey: "k1" });
    const signed = await keyed.check(item(both), WITH_GDELT, soon(), NOW);
    expect(signed.reason).toBeNull();
    expect(Object.keys(signed.unverified)).toEqual(["gdelt"]);
    expect(signed.counted.lunarcrush).toBe(1_871);
  });

  test("LunarCrush: a signer with the account's key refuses an inflated count, and leaves a topic answered under another name unverified", async () => {
    const readings = (n: number) => gtaReadings(400, 30_000, { lunarcrush: lc(n, "grand theft auto vi") });
    const v = new Verifier({ fetchImpl: apis({ bluesky: 400, wikipedia: 30_000, lunarcrush: 1_871 }).impl, spacingMs: quick, lunarcrushKey: "k1" });
    expect((await v.check(item(readings(1_871)), METHOD, soon(), NOW)).reason).toBeNull();
    const inflated = await v.check(item(readings(20_000)), METHOD, soon(), NOW);
    expect(inflated.reason).toContain("lunarcrush 1871 (sent 20000)");
    // LunarCrush answers for another topic: no count, so the reading is only unverified.
    const aliased = new Verifier({ fetchImpl: apis({ bluesky: 400, wikipedia: 30_000, lunarcrush: 1_871 }, { alias: "$gta" }).impl, spacingMs: quick, lunarcrushKey: "k1" });
    const verdict = await aliased.check(item(readings(1_871)), METHOD, soon(), NOW);
    expect(verdict.reason).toBeNull();
    expect(verdict.unverified.lunarcrush).toContain('answered for "$gta"');
    // A topic other than the one the listing binds is refused before anything is asked.
    const other = gtaReadings(400, 30_000, { lunarcrush: lc(20_656, "gta 6") });
    expect((await v.check(item(other), METHOD, soon(), NOW)).reason).toBe("lunarcrush reading: its terms are not the ones the trend's listing binds");
  });

  test("LunarCrush: an answer for another topic is never asked again for that window; other failures wait hours (no reading) or back off from fifteen minutes (an outage)", async () => {
    const readings = gtaReadings(400, 30_000, { lunarcrush: lc(1_871, "grand theft auto vi") });
    let clock = NOW * 1000;
    const lunarCalls = (calls: string[]) => calls.filter((u) => u.includes("lunarcrush")).length;
    // Answered for another topic: that window's answer cannot change, so it is not asked again while the reading counts.
    const a = apis({ bluesky: 400, wikipedia: 30_000, lunarcrush: 1_871 }, { alias: "$gta" });
    const aliased = new Verifier({ fetchImpl: a.impl, spacingMs: quick, lunarcrushKey: "k1", now: () => clock });
    await aliased.check(item(readings), METHOD, clock + 5_000, NOW);
    expect(lunarCalls(a.calls)).toBe(1);
    for (const step of [2 * 60_000, 30 * 60_000, 5 * 3_600_000, LUNARCRUSH_REFUSED_RETRY_MS, 6 * 3_600_000]) {
      clock += step;
      await aliased.check(item(readings), METHOD, clock + 5_000, NOW);
    }
    expect(lunarCalls(a.calls)).toBe(1);
    expect(aliased.sources.lunarcrush.failures).toEqual({ "other-topic": 1 });
    expect(aliased.sources.lunarcrush.cacheHits).toBe(5);
    // No reading for the window (missing hours): six hours, then twelve. An outage (a 429 rest, a
    // timeout): fifteen minutes, doubling up to six hours, where a free source starts at two minutes.
    expect(retryAfterMs("lunarcrush", "lunarcrush: 23 of 24 hourly buckets")).toBe(LUNARCRUSH_REFUSED_RETRY_MS);
    expect(retryAfterMs("lunarcrush", "lunarcrush: 23 of 24 hourly buckets", 2)).toBe(2 * LUNARCRUSH_REFUSED_RETRY_MS);
    expect(retryAfterMs("lunarcrush", "lunarcrush: rate limited")).toBe(LUNARCRUSH_RETRY_MS);
    expect(retryAfterMs("lunarcrush", "lunarcrush: rate limited", 3)).toBe(4 * LUNARCRUSH_RETRY_MS);
    expect(retryAfterMs("lunarcrush", "lunarcrush: rate limited", 9)).toBe(LUNARCRUSH_REFUSED_RETRY_MS);
    expect(retryAfterMs("bluesky", "bluesky: rate limited")).toBe(120_000);
    expect(retryAfterMs("bluesky", "bluesky: HTTP 403", 3)).toBe(480_000);
    expect(retryAfterMs("bluesky", "bluesky: HTTP 403", 12)).toBe(3_600_000);
    expect(retryAfterMs("gdelt", "gdelt: no timeline")).toBe(600_000);
  });

  test("LunarCrush: a signer counts through its keys, the one with the most calls left first, and sets aside a key whose plan does not cover the endpoint", async () => {
    const calls: string[] = [];
    const left: Record<string, number> = { free: 99, a: 300, b: 800 };
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes("lunarcrush")) return apis({ bluesky: 400, wikipedia: 30_000 }).impl(input, init);
      const key = ((init?.headers as Record<string, string>).authorization ?? "").replace("Bearer ", "");
      calls.push(key);
      if (key === "free") return Response.json({ error: "You must have an active Individual or higher subscription to use this endpoint." }, { status: 402, headers: { "x-rate-limit-day-remaining": "99" } });
      left[key]! -= 1;
      const u = new URL(url);
      const start = Number(u.searchParams.get("start"));
      const data = Array.from({ length: 24 }, (_, h) => ({ time: start + h * 3_600, contributors_created: h === 0 ? 1_871 : 0 }));
      return Response.json({ config: { topic: "grand theft auto vi" }, data }, { headers: { "x-rate-limit-day-remaining": String(left[key]), "x-rate-limit-day-reset": String(NOW + DAY) } });
    }) as typeof fetch;
    const v = new Verifier({ fetchImpl: impl, spacingMs: quick, lunarcrushKeys: ["free", "a", "b"] });
    const first = await v.check(item(gtaReadings(400, 30_000, { lunarcrush: lc(1_871, "grand theft auto vi") })), METHOD, soon(), NOW);
    expect(first.counted.lunarcrush).toBe(1_871);
    // The free key was refused (402) and the next answered: it sits out; the counts go to the key with the most left.
    expect(calls).toEqual(["free", "a"]);
    const end = hourEnd - 3_600;
    const other: Reading = { value: 1_871, windowSec: DAY, observedAt: end, ref: { topic: "grand theft auto vi", from: end - DAY, to: end } };
    await v.check(item(gtaReadings(400, 30_000, { lunarcrush: other })), METHOD, soon(), NOW);
    expect(calls.at(-1)).toBe("b");
    expect(v.lunarcrushRemaining).toBe(299 + 799);
  });

  test("LunarCrush: a signer stops counting when the account's day is nearly spent, leaving the rest to the collector", async () => {
    const a = apis({ bluesky: 400, wikipedia: 30_000, lunarcrush: 1_871 }, { remaining: 40 });
    const v = new Verifier({ fetchImpl: a.impl, spacingMs: quick, lunarcrushKey: "k1" });
    const first = await v.check(item(gtaReadings(400, 30_000, { lunarcrush: lc(1_871, "grand theft auto vi") })), METHOD, soon(), NOW);
    expect(first.counted.lunarcrush).toBe(1_871);
    expect(v.lunarcrushRemaining).toBe(40);
    const asked = a.calls.filter((u) => u.includes("lunarcrush")).length;
    // A new reading: this signer no longer asks LunarCrush today, so it stays unverified.
    const end = hourEnd - 3_600;
    const later: Reading = { value: 1_900, windowSec: DAY, observedAt: end, ref: { topic: "grand theft auto vi", from: end - DAY, to: end } };
    const next = await v.check(item(gtaReadings(400, 30_000, { lunarcrush: later })), METHOD, soon(), NOW);
    expect(next.unverified.lunarcrush).toContain("kept for the collector");
    expect(a.calls.filter((u) => u.includes("lunarcrush")).length).toBe(asked);
  });

  test("a slow source never stalls the answer: it is unverified at the deadline and counted for the next proposal", async () => {
    const hanging = apis({ bluesky: 400, wikipedia: 30_000, gdelt: 900 }, { hang: ["gdelt"] });
    const v = new Verifier({ fetchImpl: hanging.impl, spacingMs: quick, requestTimeoutMs: 60_000 });
    const readings = gtaReadings(400, 30_000, { gdelt: kw(900, ["Grand Theft Auto VI"]) });
    const started = Date.now();
    const verdict = await v.check(item(readings), WITH_GDELT, Date.now() + 300, NOW);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(verdict.reason).toBeNull();
    expect(verdict.unverified.gdelt).toBe("still counting");
  });

  test("counts each reading once: the next proposal with the same readings asks nothing", async () => {
    const a = apis({ bluesky: 400, wikipedia: 30_000 });
    const v = new Verifier({ fetchImpl: a.impl, spacingMs: quick });
    await v.check(item(gtaReadings(400, 30_000)), METHOD, soon(), NOW);
    const asked = a.calls.length;
    expect((await v.check(item(gtaReadings(400, 30_000)), METHOD, soon(), NOW)).reason).toBeNull();
    expect(a.calls.length).toBe(asked);
  });

  test("a reading that names nothing to count again is refused, so no invented source rides beside a true one; a review it cannot read leaves keyword readings unverified", async () => {
    const v = new Verifier({ fetchImpl: apis({ bluesky: 400, wikipedia: 30_000 }).impl, spacingMs: quick });
    // A true Wikipedia count beside a Bluesky number with no window or terms: half the index the signers could not check.
    const invented = { ...gtaReadings(400, 30_000), bluesky: at(400) };
    const verdict = await v.check(item(invented), METHOD, soon(), NOW);
    expect(verdict.reason).toBe("bluesky reading names no window or terms to count it again");
    const r = review(anthropic([DUNE]));
    const unread = boundTerms(record("topic:dune-part-three", r), "unavailable");
    const dune = { bluesky: kw(454, DUNE.keywords), wikipedia: wiki(20_907, "Dune:_Part_Three") };
    // The review names the article too, so neither reading can be checked: refused on coverage.
    expect((await v.check(item(dune, unread), METHOD, soon(), NOW)).reason).toContain("could not count carry 100%");
  });

  test("reads a listing's review once, keeps it when it hashes to the chain's values, and refuses a forged one", async () => {
    const r = review(anthropic([QI, DUNE]));
    let served = r;
    let asked = 0;
    const backend = (async (input: string | URL | Request) => {
      asked++;
      expect(String(input)).toBe(`https://api.example/v1/reviews/${hex(r.response)}`);
      return Response.json({ request: served.request, response: served.response });
    }) as typeof fetch;
    const v = new Verifier({ fetchImpl: backend, reviewsUrl: "https://api.example" });
    expect((await v.terms(record("topic:dune-part-three", r))).basis).toBe("review");
    expect((await v.terms(record("topic:dune-part-three", r))).keywords).toEqual(DUNE.keywords);
    expect(asked).toBe(1);
    // A backend that serves other bodies under the recorded hash binds nothing.
    served = { request: r.request, response: anthropic([{ ...DUNE, keywords: ["the"] }]) };
    expect(await new Verifier({ fetchImpl: backend, reviewsUrl: "https://api.example" }).review(record("topic:dune-part-three", r))).toBe("unavailable");
    expect(await v.review(record("topic:x", null))).toBeNull();
  });
});

describe("a signer's answer to a whole report", () => {
  const REGISTRY = address("DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc");
  const trends = [
    { slot: 0, number: 1, id: "topic:grand-theft-auto-vi", status: "active" as const, index: 50_000_000, updated_at: NOW - 600, status_since: NOW - 3600, pendingDue: 0 },
    { slot: 1, number: 2, id: "topic:star-wars-starfighter", status: "active" as const, index: 50_000_000, updated_at: NOW - 600, status_since: NOW - 3600, pendingDue: 0 },
  ];
  const chain = { trends, signers: [], threshold: 4, lastRunId: 1n, nextNumber: 3, freeSlots: [], params: {}, raw: rawOf(trends.map((t) => ({ slot: t.slot, number: t.number, listedAt: LISTED }))) } as unknown as RegistryView;
  const listingOf = async (n: number) => record(trends[n - 1]!.id, null);

  test("names every item it refuses, so the coordinator drops those and signs the rest", async () => {
    const gta = gtaReadings(400, 30_000);
    const starfighter = { bluesky: kw(99_999, ["Star Wars: Starfighter"]), wikipedia: wiki(38_114, "Star_Wars:_Starfighter") };
    const updates = [
      { slot: 0, number: 1, index: toIndexUnits(measure(gta, false, NOW).points!) },
      { slot: 1, number: 2, index: toIndexUnits(measure(starfighter, false, NOW).points!) },
    ];
    const bytes = reportBytes(REGISTRY, 2n, BigInt(NOW), updates);
    const p = { kind: "report" as const, bytes: Buffer.from(bytes).toString("base64"), items: [{ slot: 0, number: 1, id: trends[0]!.id, readings: gta }, { slot: 1, number: 2, id: trends[1]!.id, readings: starfighter }] };
    const v = new Verifier({ fetchImpl: apis({ bluesky: 400, wikipedia: 30_000 }).impl, spacingMs: quick });
    const { reason, verdicts } = await verifyProposal(p, chain, v, listingOf, METHOD, soon());
    expect(verdicts[0]!.reason).toBeNull();
    expect(reason).toStartWith("update 1: index ");
    expect([...refusedItemsOf([reason!])]).toEqual([1]);
    expect(unitsToPoints(updates[0]!.index)).toBeCloseTo(verdicts[0]!.ownPoints!, 0);
  });

  test("counts each item on the scale of the trend's listing time in its own registry read; the proposal cannot choose it", async () => {
    // A switch inside these tests' clock: trends listed from SWITCH on are measured against wider saturation points.
    const SWITCH = NOW - 3_600;
    const SCALED: Method = {
      ...METHOD,
      lunarcrush: { ...METHOD.lunarcrush, listedFrom: { fromSec: SWITCH, saturation: 100_000 } },
      wikipedia: { ...METHOD.wikipedia, listedFrom: { fromSec: SWITCH, saturation: 300_000 } },
    };
    const gta = gtaReadings(400, 30_000);
    const indexListedAt = (listedAt: number) => toIndexUnits(measureAt(gta, false, NOW, listedAt, SCALED).points!);
    const answer = (listedAt: number, index: bigint) => {
      const c = { ...chain, raw: rawOf([{ slot: 0, number: 1, listedAt }]) } as RegistryView;
      const bytes = reportBytes(REGISTRY, 2n, BigInt(NOW), [{ slot: 0, number: 1, index }]);
      const p = { kind: "report" as const, bytes: Buffer.from(bytes).toString("base64"), items: [{ slot: 0, number: 1, id: trends[0]!.id, readings: gta }] };
      return verifyProposal(p, c, new Verifier({ fetchImpl: apis({ bluesky: 400, wikipedia: 30_000 }).impl, spacingMs: quick }), listingOf, SCALED, soon());
    };
    // Wikipedia's 30,000 views weigh less against 300,000 than against 150,000: over two points, past a signer's tolerance.
    expect(Number(indexListedAt(SWITCH - 1) - indexListedAt(SWITCH)) / 1e6).toBeGreaterThan(2);
    expect((await answer(SWITCH, indexListedAt(SWITCH))).reason).toBeNull();
    expect((await answer(SWITCH - 1, indexListedAt(SWITCH - 1))).reason).toBeNull();
    expect((await answer(SWITCH, indexListedAt(SWITCH - 1))).reason).toStartWith("update 0: index ");
    expect((await answer(SWITCH - 1, indexListedAt(SWITCH))).reason).toStartWith("update 0: index ");
  });
});

describe("what a signer's counts cost", () => {
  const lunar = (calls: string[]) => calls.filter((u) => u.includes("lunarcrush")).length;
  /** LunarCrush answering each call with the next value of `values` (the last one repeats), failing with `status`, or hanging from call `hangFrom` on. */
  function lunarcrushSeries(values: number[], opts: { status?: number; hangFrom?: number } = {}) {
    const calls: string[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes("lunarcrush")) return apis({ bluesky: 400, wikipedia: 30_000 }).impl(input, init);
      calls.push(url);
      if (opts.hangFrom !== undefined && calls.length >= opts.hangFrom) return new Promise<Response>(() => {});
      if (opts.status) return new Response("upstream", { status: opts.status });
      const n = values[Math.min(calls.length - 1, values.length - 1)]!;
      const start = Number(new URL(url).searchParams.get("start"));
      const data = Array.from({ length: 24 }, (_, h) => ({ time: start + h * 3_600, contributors_created: h === 0 ? n : 0 }));
      return Response.json({ config: { topic: "grand theft auto vi" }, data }, { headers: { "x-rate-limit-day-remaining": "900", "x-rate-limit-day-reset": String(NOW + DAY) } });
    }) as typeof fetch;
    return { impl, calls };
  }
  const withLunar = (n: number) => gtaReadings(400, 30_000, { lunarcrush: lc(n, "grand theft auto vi") });

  test("a free source that keeps failing is asked again on a doubling backoff, and a resting lane answers without a request", async () => {
    let clock = NOW * 1000;
    const calls: string[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("bsky")) {
        calls.push(url);
        return new Response("forbidden", { status: 403 });
      }
      return apis({ wikipedia: 30_000 }).impl(input, init);
    }) as typeof fetch;
    const v = new Verifier({ fetchImpl: impl, spacingMs: quick, now: () => clock });
    const asked: number[] = [];
    // Every minute for 15 minutes: asked at 0, then 2, 4 and 8 minutes after each failure (0, 2, 6, 14).
    for (let minute = 0; minute <= 15; minute++) {
      clock = NOW * 1000 + minute * 60_000;
      const before = calls.length;
      await v.check(item(gtaReadings(400, 30_000)), WITH_GDELT, clock + 5_000, NOW);
      if (calls.length > before) asked.push(minute);
    }
    expect(asked).toEqual([0, 2, 6, 14]);
    expect(v.sources.bluesky).toMatchObject({ calls: 4, values: 0, failures: { "http-4xx": 4 } });
    expect(v.sources.wikipedia).toMatchObject({ calls: 1, values: 1, cacheHits: 15 });
    // GDELT refuses: its lane rests, and another reading asked meanwhile costs no request.
    const g = apis({ bluesky: 400, wikipedia: 30_000 }, { refuse: ["gdelt"] });
    const gv = new Verifier({ fetchImpl: g.impl, spacingMs: quick, now: () => clock });
    await gv.check(item(gtaReadings(400, 30_000, { gdelt: kw(900, ["Grand Theft Auto VI"]) })), WITH_GDELT, clock + 5_000, NOW);
    await gv.check(item(gtaReadings(400, 30_000, { gdelt: kw(900, ["Grand Theft Auto VI"], 1_200) })), WITH_GDELT, clock + 5_000, NOW);
    expect(g.calls.filter((u) => u.includes("gdelt")).length).toBe(1);
    expect(gv.sources.gdelt).toMatchObject({ calls: 1, failures: { "rate-limited": 1 }, noCall: { resting: 1 } });
  });

  test(`LunarCrush: a window that keeps failing costs at most ${LUNARCRUSH_MAX_ATTEMPTS} requests`, async () => {
    let clock = NOW * 1000;
    const a = lunarcrushSeries([], { status: 502 });
    const v = new Verifier({ fetchImpl: a.impl, spacingMs: quick, lunarcrushKey: "k1", now: () => clock });
    for (let step = 0; step < 40; step++) {
      await v.check(item(withLunar(1_871)), METHOD, clock + 5_000, NOW);
      clock += 15 * 60_000;
    }
    expect(lunar(a.calls)).toBe(LUNARCRUSH_MAX_ATTEMPTS);
    expect(v.sources.lunarcrush.failures).toEqual({ "server-error": LUNARCRUSH_MAX_ATTEMPTS });
    // A 429 is refused before it is served: it spends no attempt, and the window is asked again once the lane's rest ends.
    let clock2 = NOW * 1000;
    const limited = lunarcrushSeries([1_871], { status: 429 });
    const lv = new Verifier({ fetchImpl: limited.impl, spacingMs: quick, lunarcrushKey: "k1", now: () => clock2 });
    for (let step = 0; step < 12; step++) {
      await lv.check(item(withLunar(1_871)), METHOD, clock2 + 5_000, NOW);
      clock2 += 61 * 60_000;
    }
    expect(lunar(limited.calls)).toBe(12);
    expect(lv.sources.lunarcrush.failures).toEqual({ "rate-limited": 12 });
  });

  test("a host keeps its counts across a restart: the saved state names keys by fingerprint only, and a corrupt one restores nothing", async () => {
    const clock = NOW * 1000;
    const a = lunarcrushSeries([1_871]);
    const first = new Verifier({ fetchImpl: a.impl, spacingMs: quick, lunarcrushKey: "lc-secret-key-123", now: () => clock });
    expect((await first.check(item(withLunar(1_871)), METHOD, clock + 5_000, NOW)).reason).toBeNull();
    const saved = JSON.parse(JSON.stringify(first.snapshot()));
    expect(JSON.stringify(saved)).not.toContain("lc-secret-key-123");
    expect(saved.lunarcrush.keys).toEqual([expect.objectContaining({ fp: keyFingerprint("lc-secret-key-123"), remaining: 900 })]);
    const b = lunarcrushSeries([1_871]);
    const restarted = new Verifier({ fetchImpl: b.impl, spacingMs: quick, lunarcrushKey: "lc-secret-key-123", now: () => clock + 60_000 });
    expect(restarted.restore(saved)).toBe(saved.counts.length);
    expect(restarted.lunarcrushRemaining).toBe(900);
    const again = await restarted.check(item(withLunar(1_871)), METHOD, clock + 65_000, NOW);
    expect(again.reason).toBeNull();
    expect(again.counted.lunarcrush).toBe(1_871);
    expect(b.calls.length).toBe(0);
    expect(lunar(a.calls)).toBe(1);
    // Corrupt or foreign state restores nothing, and a malformed entry is left out alone.
    const fresh = () => new Verifier({ fetchImpl: b.impl, spacingMs: quick, now: () => clock });
    expect(fresh().restore("not a snapshot")).toBe(0);
    expect(fresh().restore({ v: 2, counts: saved.counts })).toBe(0);
    expect(fresh().restore({ ...saved, counts: [["x", { outcome: { kind: "value", value: -1 }, until: 1, life: 9e15, at: 1, attempts: 0 }], ...saved.counts] })).toBe(saved.counts.length);
    // Entries whose readings can no longer count are not restored.
    expect(new Verifier({ fetchImpl: b.impl, now: () => clock + 30 * DAY * 1000 }).restore(saved)).toBe(0);
  });

  test("recounts once on disagreement: a count taken over ten minutes ago that would refuse is counted again, and the item is decided on the new count", async () => {
    let clock = NOW * 1000;
    const logs: Array<{ fields: Record<string, unknown>; msg: string }> = [];
    // 2026-12-04: two signers counted a window at 833 that the collector had at 1,800; later every key gave 2,086.
    const a = lunarcrushSeries([833, 2_086]);
    const v = new Verifier({ fetchImpl: a.impl, spacingMs: quick, lunarcrushKey: "lc-secret-key-123", now: () => clock, log: (fields, msg) => logs.push({ fields, msg }) });
    const first = await v.check(item(withLunar(1_800)), METHOD, clock + 5_000, NOW);
    expect(first.reason).toContain("lunarcrush 833 (sent 1800)");
    expect(first.recounted).toBeUndefined();
    // Five minutes on: the count is fresh, so nothing is asked again.
    clock += 5 * 60_000;
    expect((await v.check(item(withLunar(1_800)), METHOD, clock + 5_000, NOW)).reason).toContain("lunarcrush 833");
    expect(lunar(a.calls)).toBe(1);
    clock += RECOUNT_AFTER_MS;
    const second = await v.check(item(withLunar(1_800)), METHOD, clock + 5_000, NOW);
    expect(second.reason).toBeNull();
    expect(second.recounted).toEqual(["lunarcrush"]);
    expect(second.counted.lunarcrush).toBe(2_086);
    expect(lunar(a.calls)).toBe(2);
    expect(v.sources.lunarcrush.recounts).toBe(1);
    // Every LunarCrush answer is logged with the time, the key's fingerprint, the value and the hours; never the key.
    const counts = logs.filter((l) => l.msg === "lunarcrush count");
    expect(counts.map((l) => l.fields.value)).toEqual([833, 2_086]);
    expect(counts.map((l) => l.fields.recount)).toEqual([false, true]);
    expect(counts[0]!.fields).toMatchObject({ key: keyFingerprint("lc-secret-key-123"), topic: "grand theft auto vi", answered: "grand theft auto vi", absent: 0 });
    expect((counts[0]!.fields.hours as number[]).length).toBe(24);
    expect(typeof counts[0]!.fields.at).toBe("string");
    expect(JSON.stringify(logs)).not.toContain("lc-secret-key-123");
  });

  test("recounts a window at most once in thirty minutes, and a recount not back by the deadline leaves the refusal on the old count", async () => {
    let clock = NOW * 1000;
    const a = lunarcrushSeries([833]);
    const v = new Verifier({ fetchImpl: a.impl, spacingMs: quick, lunarcrushKey: "k1", now: () => clock });
    await v.check(item(withLunar(1_800)), METHOD, clock + 5_000, NOW);
    clock += RECOUNT_AFTER_MS + 60_000;
    expect((await v.check(item(withLunar(1_800)), METHOD, clock + 5_000, NOW)).recounted).toEqual(["lunarcrush"]);
    expect(lunar(a.calls)).toBe(2);
    // The recount found 833 again: not asked again within thirty minutes of it, even once the new count is ten minutes old.
    for (const step of [RECOUNT_AFTER_MS + 60_000, RECOUNT_AFTER_MS]) {
      clock += step;
      expect((await v.check(item(withLunar(1_800)), METHOD, clock + 5_000, NOW)).reason).toContain("lunarcrush 833");
    }
    expect(lunar(a.calls)).toBe(2);
    clock += RECOUNT_EVERY_MS - 2 * RECOUNT_AFTER_MS;
    await v.check(item(withLunar(1_800)), METHOD, clock + 5_000, NOW);
    expect(lunar(a.calls)).toBe(3);

    // A recount still running at the deadline: refused on the old count, never let through as unverified.
    let clock2 = NOW * 1000;
    const h = lunarcrushSeries([833], { hangFrom: 2 });
    const slow = new Verifier({ fetchImpl: h.impl, spacingMs: quick, lunarcrushKey: "k1", now: () => clock2, requestTimeoutMs: 60_000 });
    await slow.check(item(withLunar(1_800)), METHOD, clock2 + 5_000, NOW);
    clock2 += RECOUNT_AFTER_MS + 60_000;
    const verdict = await slow.check(item(withLunar(1_800)), METHOD, clock2 + 200, NOW);
    expect(verdict.recounted).toEqual(["lunarcrush"]);
    expect(verdict.reason).toContain("lunarcrush 833 (sent 1800)");
    expect(verdict.unverified.lunarcrush).toBeUndefined();
    expect(verdict.counting).toBeFalsy();
  });

  test("an item refused only while its own counts are under way says so, so the coordinator does not ask another signer in its place", async () => {
    const both = gtaReadings(400, 30_000, { lunarcrush: lc(1_871, "grand theft auto vi"), gdelt: kw(900, ["Grand Theft Auto VI"]) });
    // LunarCrush still counting and GDELT refusing this host: over half unverified, but LunarCrush will be back.
    const hanging = apis({ bluesky: 400, wikipedia: 30_000 }, { hang: ["lunarcrush"], refuse: ["gdelt"] });
    const v = new Verifier({ fetchImpl: hanging.impl, spacingMs: quick, lunarcrushKey: "k1", requestTimeoutMs: 60_000 });
    const verdict = await v.check(item(both), WITH_GDELT, Date.now() + 300, NOW);
    expect(verdict.reason).toContain("lunarcrush still counting");
    expect(verdict.counting).toBe(true);
    // Without a LunarCrush key the same refusal will not change: no hint.
    const keyless = new Verifier({ fetchImpl: apis({ bluesky: 400, wikipedia: 30_000 }, { refuse: ["gdelt"] }).impl, spacingMs: quick });
    const settled = await keyless.check(item(both), WITH_GDELT, Date.now() + 2_000, NOW);
    expect(settled.reason).toContain("could not count carry");
    expect(settled.counting).toBe(false);
  });
});

describe("from the switch to authors, a signer counts Bluesky's distinct authors", () => {
  const T = BLUESKY_AUTHORS_FROM_SEC + 2 * 3_600;
  const to = T - 600;
  const day = Math.floor(T / DAY) * DAY;
  // Sixty people over the day, and one account posting ninety times in the last hour.
  const posts = [
    ...Array.from({ length: 60 }, (_, i) => ({ at: to - DAY + 600 + i * 1_400, did: `did:plc:person${i}` })),
    ...Array.from({ length: 90 }, (_, i) => ({ at: to - 3_600 + i * 30, did: "did:plc:loud" })),
  ];
  const fetchImpl = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.hostname.includes("bsky")) {
      const since = Date.parse(u.searchParams.get("since")!) / 1000;
      const until = Date.parse(u.searchParams.get("until")!) / 1000;
      const inSlice = posts.filter((p) => p.at >= since && p.at < until).sort((a, b) => b.at - a.at);
      return Response.json({ posts: inSlice.slice(0, 100).map((p) => ({ author: { did: p.did } })), hitsTotal: inSlice.length, ...(inSlice.length > 100 ? { cursor: "more" } : {}) });
    }
    if (u.hostname.includes("wikimedia")) return Response.json({ items: [{ views: 30_000 }] });
    return Response.json({ hits: [], nbHits: 0 });
  }) as typeof fetch;
  const readings = (bluesky: number): Readings => ({
    bluesky: { value: bluesky, windowSec: DAY, observedAt: to, ref: { keywords: ["Grand Theft Auto VI"], from: to - DAY, to } },
    wikipedia: { value: 30_000, windowSec: DAY, observedAt: day, ref: { article: "Grand_Theft_Auto_VI", project: "en.wikipedia", from: day - DAY, to: day } },
  });
  const check = (v: Verifier, r: Readings) => v.check({ readings: r, crypto: false, observedAt: T, listedAt: T - DAY, points: measureAt(r, false, T, T - DAY).points!, terms: GTA }, METHOD_AUTHORS, Date.now() + 5_000, T);

  test("signs the count of distinct authors, the loud account once", async () => {
    const verdict = await check(new Verifier({ fetchImpl, spacingMs: quick }), readings(61));
    expect(verdict.reason).toBeNull();
    expect(verdict.counted.bluesky).toBe(61);
  });

  test("refuses the count of posts in its place", async () => {
    const verdict = await check(new Verifier({ fetchImpl, spacingMs: quick }), readings(150));
    expect(verdict.reason).not.toBeNull();
  });
});

describe("from the hashtag switch, a signer searches a hashtag keyword as its word", () => {
  const SPOTIFY = { index: 0, asset_class: "topic", slug: "spotify-wrapped", keywords: ["Spotify Wrapped", "#SpotifyWrapped"], wikipedia_article: "Spotify_Wrapped", ticker: null };
  const r = review(anthropic([SPOTIFY]));
  const terms = boundTerms(record("topic:spotify-wrapped", r), r);
  const queries: string[] = [];
  // Twelve people say the phrase; eight more use only the tag, which the word finds and which a `#tag` term would filter to alone.
  const fetchImpl = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.hostname.includes("bsky")) {
      const q = u.searchParams.get("q")!;
      queries.push(q);
      const n = q.includes("#") ? 3 : q.includes("SpotifyWrapped") ? 20 : 12;
      return Response.json({ posts: Array.from({ length: n }, (_, i) => ({ author: { did: `did:plc:p${i}` } })), hitsTotal: n });
    }
    if (u.hostname.includes("wikimedia")) return Response.json({ items: [{ views: 30_000 }] });
    return Response.json({ hits: [], nbHits: 0 });
  }) as typeof fetch;
  const at = (to: number, bluesky: number): Readings => {
    const day = Math.floor(to / DAY) * DAY;
    return {
      bluesky: { value: bluesky, windowSec: DAY, observedAt: to, ref: { keywords: SPOTIFY.keywords, from: to - DAY, to } },
      wikipedia: { value: 30_000, windowSec: DAY, observedAt: day, ref: { article: "Spotify_Wrapped", project: "en.wikipedia", from: day - DAY, to: day } },
    };
  };
  const check = (to: number, bluesky: number) => {
    const T = to + 60;
    const readings = at(to, bluesky);
    return new Verifier({ fetchImpl, spacingMs: quick }).check({ readings, crypto: false, observedAt: T, listedAt: T - DAY, points: measureAt(readings, false, T, T - DAY).points!, terms }, METHOD_AUTHORS, Date.now() + 5_000, T);
  };

  test("a window ending at the switch counts with the word; one ending before it with the query it was read with", async () => {
    queries.length = 0;
    const after = await check(BLUESKY_TAG_WORDS_FROM_SEC, 20);
    expect(after.reason).toBeNull();
    expect(after.counted.bluesky).toBe(20);
    expect(queries).toEqual(['"Spotify Wrapped" | SpotifyWrapped']);
    queries.length = 0;
    const before = await check(BLUESKY_TAG_WORDS_FROM_SEC - 1, 3);
    expect(before.reason).toBeNull();
    expect(before.counted.bluesky).toBe(3);
    expect(queries).toEqual(['"Spotify Wrapped" | #SpotifyWrapped']);
  });

  test("refuses the hashtag-filtered count for a window after the switch", async () => {
    expect((await check(BLUESKY_TAG_WORDS_FROM_SEC + 600, 3)).reason).not.toBeNull();
  });
});
