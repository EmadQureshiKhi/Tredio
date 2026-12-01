import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ChainTrend, RegistryState } from "../src/chain";
import type { Sql } from "../src/db";
import { ErrorLog } from "../src/errors";
import { IndexHistory } from "../src/history";
import { SystemMonitor } from "../src/system";
import { json, testDb } from "./helpers";

const NOW = 1_794_000_000;
const SPONSOR = "8Y6p2utz4KwTVkNDHwvuTSWmdxgVVi8jEPv42Qv19QvU";

const trend = (identifier: string, updatedAt: number): ChainTrend => ({
  id: identifier,
  identifier,
  number: 1,
  slot: 0,
  assetClass: 6,
  status: "Active",
  createdAt: NOW - 86_400,
  updatedAt,
  statusSince: NOW - 86_400,
  index: 50,
  peakIndex: 60,
  surfacer: null,
  reviewRequestHash: null,
  reviewResponseHash: null,
  asset: null,
});
const registry: RegistryState = {
  lastRunId: BigInt(NOW - 60),
  signers: ["AjMMEss8dd4NKji8bevRY6Q4tyS1AQsQ7J2myjfXBjYB", "5bjFwkeguxDubGWFeVvBLNgkW6rRu7wJBmFPhBwGhBB7", "HdRKK9adLz6T4Gjc8s2RrcqVyV1zswBYKqzWFNYxy2pG"],
  threshold: 2,
  params: { stalenessLimit: 900, coolingWindow: 3600, retireWindow: 7200, staleRetireWindow: 21_600, settlementTolerance: 900, attentionFloor: 5, maxMoveBps: 5000 },
};

describe("the admin system view", () => {
  test("reads slots, the registry's signer set, indexer lag and each service's SOL, ranking what is wrong", async () => {
    const monitor = new SystemMonitor({
      services: [{ name: "sponsor", url: "http://sponsor/health" }],
      oracleStaleSec: 900,
      jobIntervals: { collector: 60 },
      refreshSec: {},
      store: { ping: async () => {}, jobs: async () => [], readingFreshness: async () => [] },
      chain: { cluster: "devnet", trends: async () => [trend("topic:a", NOW - 120), trend("topic:b", NOW - 2_000)], registryState: async () => registry, head: async () => ({ slot: 5_000, time: NOW - 1 }) },
      rpcReport: () => [{ label: "helius:...abcd", calls: 12, resting: false }],
      indexer: {
        progress: async () => ({ programs: [{ program: "tredio", slot: 4_800, syncedSlot: 4_900, syncedAt: (NOW - 700) * 1000 }], syncedSlot: 4_900, syncedAt: (NOW - 700) * 1000, eventsProcessed: 10 }),
        oracle: async () => ({ lastRun: null, lastSettlementAt: null, settlements24h: 0 }),
      },
      elfa: null,
      elfaLimits: { dailyPerKey: 100, monthlyPerKey: 950 },
      fallback: null,
      sources: { stats: () => [], resting: {}, configured: {} },
      ai: { report: () => [], leftToday: null, dailyCalls: 400 },
      errors: new ErrorLog(),
      secrets: [],
      fetchImpl: async () => json({ ok: true, sponsor: { address: SPONSOR, sol: 0.2 }, wallets: [{ label: "sponsor", address: SPONSOR, sol: 0.2, min: 0.5 }], lastWorkAt: NOW - 5 }),
      now: () => NOW * 1000,
    });
    const r = await monitor.build();
    expect(r.chain).toEqual({ ok: true, cluster: "devnet", slot: 5_000, slotAt: (NOW - 1) * 1000, ageSec: 1, error: null });
    expect(r.oracle).toMatchObject({ lastUpdateAgeSec: 120, staleTrends: 1, threshold: 2, signers: registry.signers, retireWindowSec: 21_600 });
    expect(r.indexer).toMatchObject({ configured: true, syncedSlot: 4_900, chainSlot: 5_000, lagSlots: 100, lagSec: 700, ok: false });
    expect(r.wallets.rows).toEqual([{ name: "sponsor", address: SPONSOR, sol: 0.2, min: 0.5 }]);
    expect(r.rpc.services[0]).toEqual({ service: "backend", endpoints: [{ provider: "helius:...abcd", requests: 12, failures: 0, healthy: true }] });
    const titles = r.problems.map((p) => p.title);
    expect(titles).toContain("1 live trend has a stale index");
    expect(titles.some((t) => /indexer is .* behind/.test(t))).toBe(true);
    expect(titles.some((t) => /holds 0\.2 SOL, under its 0\.5 SOL minimum/.test(t))).toBe(true);
    // No AI key is information, not a fault.
    expect(r.problems.find((p) => p.area === "ai")?.severity).toBe("info");
  });
});

describe("index history", () => {
  let sql: Sql;
  beforeAll(async () => {
    sql = await testDb();
  });
  afterAll(async () => {
    await sql.end();
  });

  test("the last known point and peak of listings the registry no longer holds", async () => {
    await sql`INSERT INTO index_points (trend_id, observed_at, points) VALUES ('topic:old', 100, 40), ('topic:old', 200, 75), ('topic:old', 300, 12.5), ('topic:other', 50, 9)`;
    const h = new IndexHistory(sql, {} as never);
    const known = await h.lastKnown(["topic:old", "topic:missing"]);
    expect([...known]).toEqual([["topic:old", { at: 300, points: 12.5, peak: 75 }]]);
  });
});
