import postgres from "postgres";
import { applySchema, type Sql } from "../src/db";
import { log } from "../src/log";

/** Why a database test cannot run (`bun run test` skips those files instead, outside CI; see test/run.ts). */
export const DB_REQUIRED =
  "TEST_DATABASE_URL is not set: database tests need a Postgres database they may truncate, for example TEST_DATABASE_URL=postgres://localhost:5432/tredio_test";

/** The schema the backend's tests own in the test database: dropped and made again for each file. */
export const TEST_SCHEMA = "backend_test";

/** A client whose tables live in `schema` (created when missing). */
export async function schemaClient(url: string, schema: string, max = 4): Promise<Sql> {
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await admin.end();
  return postgres(url, { max, prepare: false, onnotice: () => {}, connection: { search_path: schema } });
}

/**
 * An empty test database with the backend's schema applied, in a schema of its own, so the tables
 * are always the current ones whatever else the database holds. Tests run one file at a time, so
 * each file starts from a fresh schema.
 */
export async function testDb(): Promise<Sql> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error(DB_REQUIRED);
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
  await admin.end();
  const sql = await schemaClient(url, TEST_SCHEMA);
  await applySchema(sql);
  return sql;
}

export const quietLog = log.child({}, { level: "silent" });

/** A fetch stub answering from a route table; unmatched requests fail the test loudly. */
export function fakeFetch(routes: Array<[RegExp, (url: string, init?: RequestInit) => Response | Promise<Response>]>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = async (input: string, init?: RequestInit) => {
    calls.push({ url: input, init });
    const route = routes.find(([re]) => re.test(input));
    if (!route) throw new Error(`unexpected request ${input}`);
    return route[1](input, init);
  };
  return { impl, calls };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
