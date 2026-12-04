import { afterAll, expect, test } from "bun:test";
import postgres from "postgres";
import { applySchema, type Sql } from "../src/db";
import { DB_REQUIRED, schemaClient } from "./helpers";

// Two schemas in one database, as the test suites and the hosted databases have: each schema file
// must change its own tables, whatever the other schema holds or is doing.
const A = "schema_test_a";
const B = "schema_test_b";
const url = process.env.TEST_DATABASE_URL;
const clients: Sql[] = [];

afterAll(async () => {
  for (const c of clients) await c.end();
  if (!url) return;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${A} CASCADE; DROP SCHEMA IF EXISTS ${B} CASCADE`);
  await admin.end();
});

test("each schema gets the LunarCrush sources, even when another schema already has them or is being dropped meanwhile", async () => {
  if (!url) throw new Error(DB_REQUIRED);
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${A} CASCADE; DROP SCHEMA IF EXISTS ${B} CASCADE`);
  await admin.end();
  const a = await schemaClient(url, A);
  const b = await schemaClient(url, B);
  clients.push(a, b);
  await applySchema(a);
  // B is set up while A is dropped and made again beside it.
  const churn = (async () => {
    for (let i = 0; i < 5; i++) {
      await a.unsafe(`DROP SCHEMA IF EXISTS ${A} CASCADE; CREATE SCHEMA ${A}`);
      await applySchema(a);
    }
  })();
  await applySchema(b);
  await churn;
  for (const sql of [a, b]) {
    await sql`INSERT INTO measurements (identifier, source, metric, value, window_sec, observed_at) VALUES ('topic:x', 'lunarcrush', 'creators', 1, 86400, now())`;
    expect((await sql`SELECT count(*)::int AS n FROM measurements WHERE source = 'lunarcrush'`)[0]!.n).toBe(1);
  }
  // Running every file again changes nothing.
  await applySchema(b);
  expect((await b`SELECT count(*)::int AS n FROM measurements`)[0]!.n).toBe(1);
});
