import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { listingBytes, reportBytes } from "@tredio/sdk";
import type { LiveTrend, RegistryView } from "@tredio/sdk";
import { boostedPoints, normalizeCount, toIndexUnits } from "../src/index-method";
import { METHOD, measure } from "../src/method";
import { allocate, assetClassOf, type Candidate, decide, freeListing, freeSlots, payableSurfacer } from "../src/plan";
import { type CheckContext, checkListing, checkReport, parseReport, spotCheck } from "../src/proposal";
import { refusedItemsOf, updatesPerReport } from "../src/oracle";
import type { Status } from "../src/types";

const NOW = 1_793_900_000;
const reading = (value: number, ageSec = 60) => ({ value, windowSec: 86_400, observedAt: NOW - ageSec });

describe("index method", () => {
  test("log scale up to saturation, clipped", () => {
    expect(normalizeCount(0, 10_000, 5_000, 1)).toBe(0);
    expect(normalizeCount(5_000, 10_000, 5_000, 1)).toBeCloseTo(1);
    expect(normalizeCount(1e9, 10_000, 5_000, 1)).toBe(1);
    expect(toIndexUnits(0)).toBe(10_000n);
    expect(toIndexUnits(42.346)).toBe(42_350_000n);
  });

  test("a boost only lifts", () => {
    const base = [{ value: 0.5, weight: 1 }];
    expect(boostedPoints(base, [{ value: 0.1, weight: 1 }])).toBe(50);
    expect(boostedPoints(base, [{ value: 0.9, weight: 1 }])).toBe(70);
  });

  test("stale readings drop out; smart money needs an attention source; weights renormalize", () => {
    const m = measure({ elfa: reading(5000), bluesky: reading(1000, 99_999) }, false, NOW);
    expect(m.points).toBe(100);
    expect(m.sources).toEqual(["elfa"]);
    expect(measure({ nansen: reading(1e9) }, true, NOW).points).toBeNull();
    const withFlow = measure({ elfa: reading(5000), nansen: reading(-1e9) }, true, NOW);
    expect(withFlow.points).toBeCloseTo((100 * 0.6) / 0.8, 1);
    expect(withFlow.netflowUsd).toBe(-1e9);
    expect(METHOD.elfa.weight).toBe(0.6);
  });

  test("a GDELT count stays in the blend for 12 hours: it counts a day of articles", () => {
    const hours = (h: number) => h * 3600;
    expect(measure({ bluesky: reading(1000), gdelt: reading(7, hours(10)) }, false, NOW).sources).toEqual(["gdelt", "bluesky"]);
    expect(measure({ bluesky: reading(1000), gdelt: reading(7, hours(13)) }, false, NOW).sources).toEqual(["bluesky"]);
    expect(METHOD.gdelt.maxAgeSec).toBe(43_200);
  });
});

let slots = 0;
const trend = (id: string, over: Partial<LiveTrend> = {}): LiveTrend => ({
  slot: slots++,
  number: slots,
  id,
  status: "active",
  updated_at: NOW - 60,
  index: 50_000_000,
  status_since: NOW - 3600,
  pendingDue: 0,
  ...over,
});
const cand = (identifier: string, over: Partial<Candidate> = {}): Candidate => ({ identifier, surfacer: null, ticker: null, reviewRequestHash: null, reviewResponseHash: null, pinned: false, pick: false, ...over });
const params = { now: NOW, heartbeatSec: 420, deviationBps: 100, minCreateIndexPoints: 5, minConfirmNetflowUsd: 100_000 };
const ALICE = "8Y6p2utz4KwTVkNDHwvuTSWmdxgVVi8jEPv42Qv19QvU";
const m = (points: number | null, netflowUsd: number | null = null) => ({ points, netflowUsd, sources: [] });

describe("planning a run", () => {
  test("pending settlements first, then candidates while slots are free, then the oldest", () => {
    const live = [trend("a", { updated_at: NOW - 10 }), trend("b", { updated_at: NOW - 500 }), trend("c", { pendingDue: 1 })];
    const s = allocate(live, [cand("topic:x"), cand("topic:y")], 3, 1, 5);
    expect(s.trends.map((t) => t.id)).toEqual(["c", "b"]);
    expect(s.candidates.map((c) => c.identifier)).toEqual(["topic:x"]);
    expect(allocate(live, [cand("topic:x")], 3, 1, 0).candidates).toEqual([]);
  });

  test("a trend rotating out frees its slot for its successor, and the board is full again once it lists", () => {
    const full = [...Array.from({ length: 24 }, (_, i) => trend(`topic:t${i}`, { status: i % 2 ? "cooling" : "active" })), trend("topic:old", { status: "retired" })];
    expect(freeSlots(full, new Set(), 24)).toBe(0);
    expect(freeSlots(full, new Set(["topic:t3"]), 24)).toBe(1);
    const listed = [...full, trend("topic:new")];
    expect(freeSlots(listed, new Set(["topic:t3"]), 24)).toBe(0);
    expect(freeSlots(listed, new Set(), 24)).toBe(0);
  });

  test("versions: the base, then .2 once retired; none while one is live", () => {
    const statuses = new Map<string, Status>([["topic:a", "retired"], ["topic:b", "active"]]);
    expect(freeListing("topic:a", (id) => statuses.get(id) ?? null)).toBe("topic:a.2");
    expect(freeListing("topic:b", (id) => statuses.get(id) ?? null)).toBeNull();
    expect(freeListing("topic:c", (id) => statuses.get(id) ?? null)).toBe("topic:c");
  });

  test("updates on heartbeat, deviation or a pending settlement; riders join only a report that goes out", () => {
    const d = decide(
      [
        { trend: trend("quiet", { updated_at: NOW - 60 }), m: m(50.2) },
        { trend: trend("moved", { updated_at: NOW - 60 }), m: m(60) },
        { trend: trend("half", { updated_at: NOW - 300 }), m: m(50) },
        { trend: trend("due", { updated_at: NOW - 30, pendingDue: 1 }), m: m(50) },
      ],
      [],
      params,
    );
    expect(d.updates.map((u) => u.id)).toEqual(["moved", "due", "half"]);
    expect(decide([{ trend: trend("half", { updated_at: NOW - 300 }), m: m(50) }], [], params).updates).toEqual([]);
  });

  test("new trends: above the minimum, crypto only on inflow or a pin, with the review hashes and the ticker", () => {
    const d = decide(
      [],
      [
        { candidate: cand("topic:low"), identifier: "topic:low", m: m(3) },
        { candidate: cand("crypto:btc", { ticker: "btc", reviewRequestHash: "a".repeat(64), reviewResponseHash: "b".repeat(64), surfacer: ALICE }), identifier: "crypto:btc", m: m(40, 200_000) },
        { candidate: cand("crypto:pepe", { ticker: "pepe" }), identifier: "crypto:pepe", m: m(40, 0) },
        { candidate: cand("crypto:doge", { ticker: "doge", pinned: true, surfacer: "radar" }), identifier: "crypto:doge.2", m: m(40, null) },
      ],
      params,
    );
    expect(d.new_trends).toEqual([
      { identifier: "crypto:btc", asset_class: "crypto", index: 40_000_000, surfacer: ALICE, smart_money_confirmed: true, review_request_hash: "a".repeat(64), review_response_hash: "b".repeat(64), asset: "BTC" },
      { identifier: "crypto:doge.2", asset_class: "crypto", index: 40_000_000, surfacer: null, smart_money_confirmed: true, review_request_hash: null, review_response_hash: null, asset: "DOGE" },
    ]);
  });

  test("identifiers and surfacers", () => {
    expect(assetClassOf("person:taylor-swift")).toBe("person");
    expect(assetClassOf("world-cup")).toBe("topic");
    expect(payableSurfacer("radar")).toBeNull();
    expect(payableSurfacer(ALICE)).toBe(ALICE);
    expect(payableSurfacer("0xabc")).toBeNull();
  });
});


const REGISTRY = address("DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc");
const chain = (over: Partial<RegistryView> = {}): RegistryView => ({
  params: { stalenessLimit: 900, staleRetireWindow: 21_600, retireWindow: 7_200, settlementTolerance: 900, maxFutureSkew: 60, maxReportAge: 600 },
  raw: {} as RegistryView["raw"],
  lastRunId: 10n,
  nextNumber: 3,
  signers: [],
  threshold: 3,
  trends: [{ slot: 0, number: 1, id: "jensen-huang", status: "active", index: 40_000_000, updated_at: NOW - 600, status_since: NOW - 3600, pendingDue: 0 }],
  freeSlots: [1, 2],
  ...over,
});
const ctx = (over: Partial<CheckContext> = {}): CheckContext => ({ registry: REGISTRY, chain: chain(), now: NOW, method: METHOD, maxSkewSec: 120, minConfirmNetflowUsd: 100_000, ...over });
const readings = { elfa: reading(2_000), wikipedia: reading(40_000) };
const points = measure(readings, false, NOW).points!;

describe("a signer's checks", () => {
  const report = (index: bigint, over: { runId?: bigint; at?: number; slot?: number; number?: number } = {}) => {
    const bytes = reportBytes(REGISTRY, over.runId ?? 11n, BigInt(over.at ?? NOW), [{ slot: over.slot ?? 0, number: over.number ?? 1, index }]);
    return { kind: "report" as const, bytes: Buffer.from(bytes).toString("base64"), items: [{ slot: over.slot ?? 0, number: over.number ?? 1, id: "jensen-huang", readings }] };
  };
  const good = toIndexUnits(points);

  test("signs an index it computes itself from the readings", () => {
    expect(parseReport(Buffer.from(report(good).bytes, "base64")).updates[0]!.index).toBe(good);
    expect(checkReport(report(good), ctx())).toBeNull();
  });

  test("refuses an index the readings do not give, an old run, a far clock, another trend or another registry", () => {
    expect(checkReport(report(good + 10_000n), ctx())).toContain("is not the method's");
    expect(checkReport(report(good, { runId: 10n }), ctx())).toContain("run id");
    expect(checkReport(report(good, { at: NOW - 600 }), ctx())).toContain("clock");
    expect(checkReport(report(good, { number: 2 }), ctx())).toContain("no live trend");
    expect(checkReport(report(good), ctx({ registry: address("11111111111111111111111111111111") }))).toBe("another registry");
  });

  test("refuses a run id far ahead (the registry would keep it for good), an empty report, and a time the program would refuse", () => {
    expect(checkReport(report(good, { runId: BigInt(NOW) + 64n }), ctx())).toBeNull();
    expect(checkReport(report(good, { runId: BigInt(NOW) + 65n }), ctx())).toContain("too far ahead");
    expect(checkReport(report(good, { runId: 2n ** 64n - 1n }), ctx())).toContain("too far ahead");
    const empty = { kind: "report" as const, bytes: Buffer.from(reportBytes(REGISTRY, 11n, BigInt(NOW), [])).toString("base64"), items: [] };
    expect(checkReport(empty, ctx())).toBe("a report with no updates");
    // The program accepts at most 60 s ahead of its clock: bytes it would refuse are never signed.
    expect(checkReport(report(good, { at: NOW + 59 }), ctx())).toBeNull();
    expect(checkReport(report(good, { at: NOW + 90 }), ctx())).toContain("clock");
  });

  test("listings: the next number, a free slot, the method's index, and smart money for crypto", () => {
    const listing = (identifier: string, cls: number, index: bigint, smart = false, number = 3, slot = 1) =>
      Buffer.from(
        listingBytes(REGISTRY, { slot, number, observedAt: BigInt(NOW), index, assetClass: cls, smartMoneyConfirmed: smart, surfacer: REGISTRY, reviewRequestHash: new Uint8Array(32), reviewResponseHash: new Uint8Array(32), asset: "", identifier }),
      ).toString("base64");
    expect(checkListing({ kind: "listing", bytes: listing("nvidia", 6, good), readings, pinned: false }, ctx())).toBeNull();
    expect(checkListing({ kind: "listing", bytes: listing("nvidia", 6, good, false, 4), readings, pinned: false }, ctx())).toBe("not the next trend number");
    expect(checkListing({ kind: "listing", bytes: listing("nvidia", 6, good, false, 3, 0), readings, pinned: false }, ctx())).toBe("slot not free");
    expect(checkListing({ kind: "listing", bytes: listing("crypto:pepe", 0, good, true), readings, pinned: false }, ctx())).toBe("crypto needs smart-money inflow");
    expect(checkListing({ kind: "listing", bytes: listing("crypto:pepe", 0, good, true), readings, pinned: true }, ctx())).toBeNull();
  });

  test("re-fetches a Wikipedia reading that names its article and refuses a mismatch", async () => {
    let calls = 0;
    const api = (views: number) => (async () => (calls++, new Response(JSON.stringify({ items: [{ views }] })))) as unknown as typeof fetch;
    const r = (article: string) => ({ wikipedia: { ...reading(40_000), ref: { article } } });
    expect((await spotCheck(r("Jensen_Huang"), api(41_000))).reason).toBeNull();
    expect((await spotCheck(r("Lisa_Su"), api(10_000))).reason).toContain("do not match");
    const down = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect((await spotCheck(r("Satya_Nadella"), down)).reason).toBeNull();
    // A finished day's views never change: the second check of the same day asks Wikimedia nothing.
    const before = calls;
    expect((await spotCheck(r("Jensen_Huang"), api(1))).reason).toBeNull();
    expect(calls).toBe(before);
  });
});

describe("the coordinator", () => {
  test("a report carries as many updates as fit 1,232 bytes with the threshold's signatures", () => {
    expect(updatesPerReport(4)).toBe(24);
    expect(updatesPerReport(5)).toBe(16);
    expect(updatesPerReport(6)).toBe(8);
    expect(updatesPerReport(3)).toBe(24);
  });

  test("it reads which items signers refused, to drop them and ask again", () => {
    expect([...refusedItemsOf(["update 3: index 1 is not the method's 2", "item 0 does not match its update", "run id not above the chain's", "HTTP 502"])].sort()).toEqual([0, 3]);
  });
});
