import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Sql } from "../src/db";
import { Store } from "../src/store";
import { testDb } from "./helpers";

/** An admin's Phoenix link for a trend: unset (the ticker match applies), a symbol, none, and back to unset. */

let sql: Sql;
beforeAll(async () => {
  sql = await testDb();
});
afterAll(async () => {
  await sql.end();
});

test("a trend's market link is set, cleared to none, and returned to the ticker match", async () => {
  const store = new Store(sql);
  expect(await store.trendMarket("topic:jensen-huang")).toBeUndefined();
  await store.setTrendMarket("topic:jensen-huang", "NVDA", "admin-a");
  expect(await store.trendMarket("topic:jensen-huang")).toBe("NVDA");
  await store.setTrendMarket("topic:jensen-huang", null, "admin-b");
  expect(await store.trendMarket("topic:jensen-huang")).toBeNull();
  const [row] = await sql<{ set_by: string }[]>`SELECT set_by FROM trend_markets WHERE identifier = 'topic:jensen-huang'`;
  expect(row!.set_by).toBe("admin-b");
  await store.setTrendMarket("topic:jensen-huang", undefined, "admin-b");
  expect(await store.trendMarket("topic:jensen-huang")).toBeUndefined();
});
