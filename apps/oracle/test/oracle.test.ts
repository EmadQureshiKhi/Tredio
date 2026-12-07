import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { listingBytes, METHOD_HELD as METHOD_NOW, measure as measureAt, normalizeCount, reportBytes, toIndexUnits, type Method, type Readings} from "@tredio/sdk";
import type { LiveTrend, RegistryView } from "@tredio/sdk";
import { allocate, assetClassOf, type Candidate, decide, freeListing, freeSlots, payableSurfacer } from "../src/plan";
import { type CheckContext, checkListing, checkReport, listedAtOf, MAX_RUN_ID_LEAD, parseListing, parseReport } from "../src/proposal";
import { measureSample, refusedItemsOf, updatesPerReport } from "../src/oracle";
import { rawOf } from "./registry-slots";
import type { Status } from "../src/types";

const NOW = 1_793_900_000;
/** The method in force, as if readings had been held since a day before these tests' clock: these tests are about the method, not the switch to it. */
const METHOD: Method = { ...METHOD_NOW, transition: null, heldFromSec: NOW - 86_400 };
/** The live trends in these tests were listed a day before their clock. */
const LISTED = NOW - 86_400;
const measure = (readings: Readings, crypto: boolean, observedAt: number, m: Method = METHOD) => measureAt(readings, crypto, observedAt, LISTED, m);

const reading = (value: number, ageSec = 60) => ({ value, windowSec: 86_400, observedAt: NOW - ageSec });

describe("index method", () => {
  test("log scale up to saturation, clipped", () => {
    expect(normalizeCount(0, 10_000, 5_000)).toBe(0);
    expect(normalizeCount(5_000, 10_000, 5_000)).toBeCloseTo(1);
    expect(normalizeCount(1e9, 10_000, 5_000)).toBe(1);
    expect(toIndexUnits(0)).toBe(10_000n);
    expect(toIndexUnits(42.346)).toBe(42_350_000n);
  });

  test("a reading that had left its window before readings were held never counts; smart money and Hacker News never stand in for an attention source", () => {
    // Bluesky's reading had left its two-hour window before holding began, so LunarCrush is alone: no index.
    expect(measure({ lunarcrush: reading(20_000), bluesky: reading(1000, 99_999) }, false, NOW).points).toBeNull();
    const two = measure({ lunarcrush: reading(20_000), wikipedia: reading(150_000), bluesky: reading(1000, 99_999) }, false, NOW);
    expect(two.points).toBe(100);
    expect(two.sources).toEqual(["lunarcrush", "wikipedia"]);
    expect(measure({ nansen: reading(1e9) }, true, NOW).points).toBeNull();
    expect(measure({ lunarcrush: reading(20_000), nansen: reading(1e9), hn: reading(300) }, true, NOW).points).toBeNull();
    const withFlow = measure({ lunarcrush: reading(20_000), wikipedia: reading(150_000), nansen: reading(-1e9) }, true, NOW);
    // LunarCrush (0.6) and Wikipedia (0.25) at full attention, smart money (0.2) selling hard:
    // LunarCrush's weight share (0.57) is capped at a half, the other two share the rest by weight.
    expect(withFlow.points).toBeCloseTo(100 * (0.5 + 0.5 * (0.25 / 0.45)), 1);
    expect(withFlow.netflowUsd).toBe(-1e9);
    expect(METHOD.lunarcrush.weight).toBe(0.6);
  });

  test("GDELT is out of the blend, and a held reading counts at any age", () => {
    const hours = (h: number) => h * 3600;
    expect(measure({ bluesky: reading(1000), gdelt: reading(7, hours(1)) }, false, NOW).points).toBeNull();
    expect(measure({ bluesky: reading(1000), wikipedia: reading(9), gdelt: reading(7, hours(1)) }, false, NOW).sources).toEqual(["wikipedia", "bluesky"]);
    expect(measure({ bluesky: reading(1000, hours(20)), wikipedia: reading(9) }, false, NOW).sources).toEqual(["wikipedia", "bluesky"]);
    expect(METHOD.gdelt.weight).toBe(0);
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
const m = (points: number | null, netflowUsd: number | null = null) => ({ points, netflowUsd, sources: [], shares: {} });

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
const JENSEN = { slot: 0, number: 1, id: "jensen-huang", status: "active" as const, index: 40_000_000, updated_at: NOW - 600, status_since: NOW - 3600, pendingDue: 0 };
const chain = (over: Partial<RegistryView> = {}, listedAt = LISTED): RegistryView => {
  const trends = over.trends ?? [JENSEN];
  return {
    params: { stalenessLimit: 900, staleRetireWindow: 21_600, retireWindow: 7_200, settlementTolerance: 900, maxFutureSkew: 60, maxReportAge: 600 },
    raw: rawOf(trends.map((t) => ({ slot: t.slot, number: t.number, listedAt }))),
    lastRunId: 10n,
    nextNumber: 3,
    signers: [],
    threshold: 3,
    trends,
    freeSlots: [1, 2],
    ...over,
  };
};
const ctx = (over: Partial<CheckContext> = {}): CheckContext => ({ registry: REGISTRY, chain: chain(), now: NOW, method: METHOD, maxSkewSec: 120, minConfirmNetflowUsd: 100_000, ...over });
const readings = { lunarcrush: reading(2_000), wikipedia: reading(40_000) };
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
    expect(checkReport(report(good, { runId: BigInt(NOW) * 1000n + MAX_RUN_ID_LEAD }), ctx())).toBeNull();
    expect(checkReport(report(good, { runId: BigInt(NOW) * 1000n + MAX_RUN_ID_LEAD + 1n }), ctx())).toContain("too far ahead");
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
    // A signer reads the review hashes and the ticker from the bytes, to bind the listing's terms.
    const reviewed = Buffer.from(
      listingBytes(REGISTRY, { slot: 1, number: 3, observedAt: BigInt(NOW), index: good, assetClass: 0, smartMoneyConfirmed: true, surfacer: REGISTRY, reviewRequestHash: new Uint8Array(32).fill(0xab), reviewResponseHash: new Uint8Array(32).fill(0xcd), asset: "PEPE", identifier: "crypto:pepe" }),
    );
    expect(parseListing(reviewed)).toMatchObject({ identifier: "crypto:pepe", asset: "PEPE", reviewRequestHash: "ab".repeat(32), reviewResponseHash: "cd".repeat(32) });
    expect(parseListing(Buffer.from(listing("nvidia", 6, good), "base64"))).toMatchObject({ asset: null, reviewRequestHash: null, reviewResponseHash: null });
  });

  test("refuses an update whose readings leave fewer than two attention sources", () => {
    const one = { kind: "report" as const, bytes: report(good).bytes, items: [{ slot: 0, number: 1, id: "jensen-huang", readings: { lunarcrush: reading(2_000) } }] };
    expect(checkReport(one, ctx())).toBe("update 0: fewer live sources than the method needs");
  });
});

describe("the wider scale goes by each trend's listing time, read from the registry", () => {
  // A switch inside these tests' clock: trends listed from SWITCH on are measured against wider saturation points.
  const SWITCH = NOW - 3_600;
  const scaled = (fromSec: number): Method => ({
    ...METHOD,
    lunarcrush: { ...METHOD.lunarcrush, listedFrom: { fromSec, saturation: 100_000 } },
    wikipedia: { ...METHOD.wikipedia, listedFrom: { fromSec, saturation: 300_000 } },
  });
  const SCALED = scaled(SWITCH);
  // Busy enough on LunarCrush and Wikipedia that the two scales differ.
  const busy = { lunarcrush: reading(40_000), wikipedia: reading(60_000), bluesky: reading(1_000) };
  const indexListedAt = (listedAt: number, m = SCALED) => toIndexUnits(measureAt(busy, false, NOW, listedAt, m).points!);
  const narrow = indexListedAt(SWITCH - 1);
  const wide = indexListedAt(SWITCH);
  const report = (index: bigint) => ({ kind: "report" as const, bytes: Buffer.from(reportBytes(REGISTRY, 11n, BigInt(NOW), [{ slot: 0, number: 1, index }])).toString("base64"), items: [{ slot: 0, number: 1, id: "jensen-huang", readings: busy }] });
  const listedAtSlot = (listedAt: number) => ctx({ chain: chain({}, listedAt), method: SCALED });

  test("a signer checks a report on the scale of the trend's listing time in its own registry read", () => {
    expect(wide).toBeLessThan(narrow);
    expect(checkReport(report(narrow), listedAtSlot(SWITCH - 1))).toBeNull();
    expect(checkReport(report(wide), listedAtSlot(SWITCH - 1))).toContain("is not the method's");
    expect(checkReport(report(wide), listedAtSlot(SWITCH))).toBeNull();
    expect(checkReport(report(narrow), listedAtSlot(SWITCH))).toContain("is not the method's");
  });

  test("a slot that does not hold the trend gives no listing time, and its update is refused", () => {
    const c = ctx({ chain: chain({ raw: rawOf([{ slot: 0, number: 9, listedAt: LISTED }]) }), method: SCALED });
    expect(listedAtOf(c.chain, 0, 1)).toBeNull();
    expect(listedAtOf(chain({}, SWITCH), 0, 1)).toBe(SWITCH);
    expect(checkReport(report(narrow), c)).toBe("update 0: no listing time for trend 1 in slot 0");
  });

  test("a listing is measured on the scale of its own observation time, which the registry keeps as the slot's created_at", () => {
    const listing = (index: bigint) => ({
      kind: "listing" as const,
      bytes: Buffer.from(listingBytes(REGISTRY, { slot: 1, number: 3, observedAt: BigInt(NOW), index, assetClass: 6, smartMoneyConfirmed: false, surfacer: REGISTRY, reviewRequestHash: new Uint8Array(32), reviewResponseHash: new Uint8Array(32), asset: "", identifier: "nvidia" })).toString("base64"),
      readings: busy,
      pinned: false,
    });
    // Listed after the switch: the wider scale.
    expect(checkListing(listing(indexListedAt(NOW)), ctx({ method: SCALED }))).toBeNull();
    expect(indexListedAt(NOW)).toBe(wide);
    expect(checkListing(listing(narrow), ctx({ method: SCALED }))).toBe("index is not the method's");
    // At the switch: the wider scale; a second before it: the old one.
    expect(checkListing(listing(wide), ctx({ method: scaled(NOW) }))).toBeNull();
    expect(checkListing(listing(narrow), ctx({ method: scaled(NOW + 1) }))).toBeNull();
    expect(checkListing(listing(wide), ctx({ method: scaled(NOW + 1) }))).toBe("index is not the method's");
  });

  test("the coordinator measures each trend on the scale the signers check it on, so its reports pass their checks", () => {
    const before = { ...JENSEN, updated_at: NOW - 600 };
    const after = { ...JENSEN, slot: 1, number: 2, id: "nvidia" };
    const c = chain({ trends: [before, after], raw: rawOf([{ slot: 0, number: 1, listedAt: SWITCH - 1 }, { slot: 1, number: 2, listedAt: SWITCH }]) });
    const sample = measureSample(c, [before, after], [{ identifier: "topic:fresh" }], () => busy, NOW, SCALED);
    expect(sample.trends.map((x) => toIndexUnits(x.m.points!))).toEqual([narrow, wide]);
    // A listing proposed now is listed now, after the switch.
    expect(toIndexUnits(sample.listings[0]!.m.points!)).toBe(wide);
    const { updates } = decide(sample.trends, [], params);
    expect(updates.map((u) => BigInt(u.index))).toEqual([narrow, wide]);
    const bytes = reportBytes(REGISTRY, 11n, BigInt(NOW), updates.map((u) => ({ slot: u.slot, number: u.number, index: BigInt(u.index) })));
    const p = { kind: "report" as const, bytes: Buffer.from(bytes).toString("base64"), items: updates.map((u) => ({ slot: u.slot, number: u.number, id: u.id, readings: busy })) };
    expect(checkReport(p, ctx({ chain: c, method: SCALED }))).toBeNull();
    // A trend its slot no longer holds is left out of the run.
    expect(measureSample({ raw: rawOf([]) }, [before], [], () => busy, NOW, SCALED).trends).toEqual([]);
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
    // A signer names every item it refuses in one answer.
    expect([...refusedItemsOf(["update 1: bluesky reading: its terms are not the ones the trend's listing binds; update 4: index 50 is not within 1 of this signer's 61"])].sort()).toEqual([1, 4]);
  });
});
