import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;

/** The table layout this code writes; a schema holding another layout is refused. */
export const LAYOUT = "solana-1";

/** Tables rebuilt from `events` by a resync; `events`, `cursor` and `meta` are the raw input. */
export const DERIVED_TABLES = [
  "config_changes",
  "signer_changes",
  "params_changes",
  "fee_withdrawals",
  "trends",
  "index_points",
  "trend_status_changes",
  "settlements",
  "oracle_runs",
  "rejected_items",
  "series",
  "positions",
  "outcome_flows",
  "outcome_moves",
  "book_markets",
  "book_orders",
  "book_trades",
  "seats",
  "seat_collections",
  "book_skips",
  "perp_positions",
  "perp_history",
  "perp_funding",
  "pool_deposits",
  "curves",
  "coin_trades",
  "coin_balances",
  "coin_moves",
  "curation",
  "curation_claims",
  "accounts",
  "sessions",
  "deposits",
  "withdrawals",
  "faucet_drips",
] as const;

export const RAW_TABLES = ["meta", "events", "cursor"] as const;
export const VIEWS = ["outcome_holdings"] as const;

/**
 * A client whose connections all work inside `schema`. TLS follows the URL (`sslmode=require`);
 * statements are not prepared, so a pooler in transaction mode works too.
 */
export function connect(url: string, schema: string, max = 4): Sql {
  return postgres(url, {
    max,
    idle_timeout: 30,
    connect_timeout: 10,
    prepare: false,
    onnotice: () => {},
    connection: { search_path: schema, application_name: "tredio-indexer" },
  });
}

/**
 * Creates the schema and applies every migration in order (each one is idempotent). A schema
 * that already holds tables of another layout, or another cluster's data, is refused rather
 * than mixed with this one.
 */
export async function migrate(sql: Sql, schema: string, cluster: string): Promise<string[]> {
  await sql.unsafe(`create schema if not exists "${schema}"`);
  const tables = await sql<{ table_name: string }[]>`select table_name from information_schema.tables where table_schema = ${schema}`;
  if (tables.length > 0) {
    const hasMeta = tables.some((t) => t.table_name === "meta");
    const rows = hasMeta ? await sql<{ key: string; value: string }[]>`select key, value from meta` : [];
    const layout = rows.find((r) => r.key === "layout")?.value;
    if (layout !== LAYOUT) throw new Error(`schema "${schema}" holds tables of another layout (${layout ?? "unmarked"}); set INDEXER_SCHEMA to an empty or new schema`);
    const held = rows.find((r) => r.key === "cluster")?.value;
    if (held && held !== cluster) throw new Error(`schema "${schema}" holds ${held} data; set INDEXER_SCHEMA to another schema for ${cluster}`);
  }
  const dir = join(import.meta.dir, "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) await sql.unsafe(readFileSync(join(dir, file), "utf8"));
  await sql`insert into meta (key, value) values ('layout', ${LAYOUT}), ('cluster', ${cluster}) on conflict (key) do nothing`;
  return files;
}

/**
 * Holds a session advisory lock on the schema for as long as the returned release is not
 * called, so two indexers (or an indexer and a resync) never write the same tables. Returns
 * null when another process holds it.
 */
export async function lockSchema(sql: Sql, schema: string): Promise<(() => Promise<void>) | null> {
  const conn = await sql.reserve();
  const [row] = await conn<{ ok: boolean }[]>`select pg_try_advisory_lock(hashtext(${"tredio-indexer:" + schema})) as ok`;
  if (!row?.ok) {
    conn.release();
    return null;
  }
  return async () => {
    await conn`select pg_advisory_unlock(hashtext(${"tredio-indexer:" + schema}))`.catch(() => {});
    conn.release();
  };
}
