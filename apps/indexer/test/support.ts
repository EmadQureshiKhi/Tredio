import { connect, DERIVED_TABLES, migrate, type Sql } from "../src/db";
import { extractEvents, type TxRecord } from "../src/extract";
import { silentLog } from "../src/log";
import { commitEvents } from "../src/store";
import { PROGRAMS } from "./fixtures";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DATABASE_URL) {
  console.warn("Database tests skipped: set TEST_DATABASE_URL to a Postgres database the tests may write (each run uses its own schema).");
}

/** A fresh, migrated schema of its own; `drop` removes it. */
export async function freshSchema(): Promise<{ sql: Sql; schema: string; drop: () => Promise<void> }> {
  const schema = `indexer_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const sql = connect(TEST_DATABASE_URL!, schema);
  await migrate(sql, schema, "devnet");
  return {
    sql,
    schema,
    drop: async () => {
      await sql.unsafe(`drop schema if exists "${schema}" cascade`);
      await sql.end({ timeout: 5 });
    },
  };
}

/** Commits transactions one by one, each program's events with its cursor; returns the events stored for the first time. */
export async function commitAll(sql: Sql, txs: TxRecord[]): Promise<number> {
  let n = 0;
  for (const t of txs) {
    for (const p of PROGRAMS) {
      const { events } = extractEvents(t, p);
      n += await commitEvents(sql, { program: p.id, signature: t.signature, slot: t.slot, blockTime: new Date(t.blockTime! * 1000) }, events, silentLog);
    }
  }
  return n;
}

/** Every derived table's rows in a stable order. */
export async function snapshot(sql: Sql): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const t of DERIVED_TABLES) out[t] = [...(await sql.unsafe(`select * from ${t} x order by x::text`))];
  return out;
}

export async function count(sql: Sql, table: string): Promise<number> {
  const [r] = await sql.unsafe<{ n: number }[]>(`select count(*)::int as n from ${table}`);
  return r!.n;
}

/** Query rows as a plain array (what `toEqual` compares against). */
export async function rows(q: PromiseLike<readonly object[]>): Promise<object[]> {
  return [...(await q)];
}
