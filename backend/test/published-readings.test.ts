import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type AppDeps, createApp } from "../src/api/app";
import type { ChainReader, ChainTrend } from "../src/chain";
import { loadConfig } from "../src/config";
import type { Sql } from "../src/db";
import { Store } from "../src/store";
import { quietLog, testDb } from "./helpers";

// The public API shows a trend's readings only once a report that could use them is on chain, so it
// never hands out the next index before the signers have signed it.

const NOW = 1_796_400_000;
const REPORTED_AT = NOW - 600;
const trend: ChainTrend = {
  id: "trend-star-wars",
  identifier: "topic:star-wars-starfighter",
  assetClass: 6,
  status: "Active",
  createdAt: NOW - 86_400,
  updatedAt: REPORTED_AT,
  statusSince: NOW - 86_400,
  index: 51.05,
  peakIndex: 87.54,
  number: 9,
  slot: 3,
  surfacer: null,
  reviewRequestHash: null,
  reviewResponseHash: null,
  asset: null,
};

let sql: Sql;
beforeAll(async () => {
  sql = await testDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await sql`TRUNCATE measurements RESTART IDENTITY`;
});

function app() {
  const chain = { trends: async () => [trend], lastRunId: async () => 0n, staleRetireWindow: async () => 7_200 } as unknown as ChainReader;
  const deps = {
    cfg: loadConfig({ DATABASE_URL: "postgres://unused", ORACLE_TOKEN: "t".repeat(32) }),
    store: new Store(sql),
    chain,
    collector: { unmeasured: (id: string) => (id === "topic:star-wars-starfighter" ? { gdelt: "a note" } : {}) },
    radar: {},
    ai: { enabled: false, providers: [] },
    gdelt: { available: true },
    rings: { nansen: null },
    jobs: {},
    adminSessionSecret: "s".repeat(64),
    history: { summaries: async () => new Map(), points: async () => [] },
    autopilot: { store: {}, service: {} },
    push: {},
    alerts: {},
    facilitator: null,
    oracleLog: { view: async () => ({}) },
    log: quietLog,
    now: () => NOW * 1000,
  } as unknown as AppDeps;
  return createApp(deps);
}

const add = (source: string, value: number, takenAt: number) =>
  sql`INSERT INTO measurements (identifier, source, metric, value, window_sec, observed_at, created_at) VALUES ('topic:star-wars-starfighter', ${source}, 'n', ${value}, 86400, to_timestamp(${takenAt - 60}), to_timestamp(${takenAt}))`;

test("a reading taken after the trend's last report waits for the next one, on the list, the trend page and its history", async () => {
  await add("bluesky", 66, REPORTED_AT - 300);
  await add("lunarcrush", 136, REPORTED_AT - 1_200);
  // Taken after the last report: the next report will use them, so they stay out of public view.
  await add("bluesky", 900, REPORTED_AT + 120);
  await add("gdelt", 40, REPORTED_AT + 200);
  const a = app();
  const list = (await (await a.request("/v1/trends")).json()) as { trends: Array<{ createdAt: number; updatedAt: number; readings: Record<string, { value: number } | null> }> };
  // Each trend's listing time (the slot's `created_at`), which decides its scale, beside its last report's time.
  expect(list.trends[0]).toMatchObject({ createdAt: NOW - 86_400, updatedAt: REPORTED_AT });
  const shown = list.trends[0]!.readings;
  expect(shown.bluesky?.value).toBe(66);
  expect(shown.lunarcrush?.value).toBe(136);
  expect(shown.gdelt ?? null).toBeNull();
  const page = (await (await a.request("/v1/trends/topic:star-wars-starfighter")).json()) as { trend: { readings: Record<string, { value: number } | null>; unmeasured: Record<string, string> }; history: Array<{ source: string; value: number }> };
  expect(page.trend.readings.bluesky?.value).toBe(66);
  expect(page.trend.unmeasured).toEqual({ gdelt: "a note" });
  expect(page.history.map((h) => `${h.source} ${h.value}`).sort()).toEqual(["bluesky 66", "lunarcrush 136"]);
});
