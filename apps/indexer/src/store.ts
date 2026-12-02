import { DERIVED_TABLES, type Sql, type Tx } from "./db";
import { decodeEvent, toJson } from "./decode";
import type { ProgramName } from "./deployments";
import { applyEvents } from "./derive";
import type { ChainEvent } from "./extract";
import type { Log } from "./log";

export interface Cursor {
  program: string;
  /** The newest transaction processed. */
  signature: string | null;
  slot: number | null;
  blockTime: Date | null;
}

export interface CursorRow extends Cursor {
  syncedSlot: number | null;
  syncedAt: Date | null;
}

export async function readCursor(sql: Sql | Tx, program: string): Promise<CursorRow | null> {
  const [r] = await sql<{ signature: string | null; slot: string | null; block_time: Date | null; synced_slot: string | null; synced_at: Date | null }[]>`
    select signature, slot, block_time, synced_slot, synced_at from cursor where program = ${program}`;
  if (!r) return null;
  return {
    program,
    signature: r.signature,
    slot: r.slot === null ? null : Number(r.slot),
    blockTime: r.block_time,
    syncedSlot: r.synced_slot === null ? null : Number(r.synced_slot),
    syncedAt: r.synced_at,
  };
}

export async function writeCursor(sql: Sql | Tx, c: Cursor): Promise<void> {
  await sql`
    insert into cursor (program, signature, slot, block_time, updated_at) values (${c.program}, ${c.signature}, ${c.slot}, ${c.blockTime}, now())
    on conflict (program) do update set
      signature = excluded.signature, slot = excluded.slot, block_time = coalesce(excluded.block_time, cursor.block_time), updated_at = now()`;
}

/** The chain's slot the indexer held everything up to, and when. */
export async function writeSynced(sql: Sql | Tx, program: string, slot: number, at: Date): Promise<void> {
  await sql`
    insert into cursor (program, synced_slot, synced_at, updated_at) values (${program}, ${slot}, ${at}, now())
    on conflict (program) do update set synced_slot = excluded.synced_slot, synced_at = excluded.synced_at, updated_at = now()`;
}

/** Rows per insert statement (12 parameters each, well under Postgres' 65535). */
const INSERT_BATCH = 1000;

const EVENT_COLUMNS = ["signature", "log_index", "slot", "tx_index", "ix_index", "block_time", "program", "instruction", "name", "data", "raw"] as const;

/**
 * Stores events and applies the new ones to the derived tables, and moves the cursor (unless
 * null), all in one transaction. Committing the same events again stores and applies nothing.
 * Returns the number of events stored for the first time.
 */
export async function commitEvents(sql: Sql, cursor: Cursor | null, events: ChainEvent[], log: Log, isolate = false): Promise<number> {
  return sql.begin(async (tx) => {
    const keys = new Set<string>();
    for (let i = 0; i < events.length; i += INSERT_BATCH) {
      const rows = events.slice(i, i + INSERT_BATCH).map((e) => ({
        signature: e.signature,
        log_index: e.logIndex,
        slot: e.slot,
        tx_index: e.txIndex,
        ix_index: e.ixIndex,
        block_time: e.blockTime,
        program: e.program,
        instruction: e.instruction,
        name: e.name,
        data: tx.json(toJson(e.data) as never),
        raw: Buffer.from(e.raw),
      }));
      const inserted = await tx<{ signature: string; log_index: number }[]>`
        insert into events ${tx(rows, ...EVENT_COLUMNS)}
        on conflict (signature, log_index) do nothing
        returning signature, log_index`;
      for (const r of inserted) keys.add(`${r.signature}#${r.log_index}`);
    }
    const fresh = events.filter((e) => keys.has(`${e.signature}#${e.logIndex}`));
    if (fresh.length) await applyEvents(tx, fresh, log, isolate);
    if (cursor) await writeCursor(tx, cursor);
    return fresh.length;
  });
}

/** Empties every derived table. */
export async function truncateDerived(sql: Sql | Tx): Promise<void> {
  await sql.unsafe(`truncate ${DERIVED_TABLES.join(", ")}`);
}

interface EventRow {
  signature: string;
  log_index: number;
  slot: string;
  tx_index: number | null;
  ix_index: number;
  block_time: Date | null;
  program: ProgramName;
  instruction: string | null;
  name: string;
  raw: Uint8Array;
}

/** A stored event, decoded again from its bytes. */
export function fromRow(r: EventRow): ChainEvent {
  const raw = new Uint8Array(r.raw);
  const { name, data } = decodeEvent(r.program, raw);
  return {
    signature: r.signature,
    logIndex: r.log_index,
    slot: Number(r.slot),
    txIndex: r.tx_index,
    ixIndex: r.ix_index,
    blockTime: r.block_time,
    program: r.program,
    instruction: r.instruction,
    name,
    data,
    raw,
  };
}

/**
 * Rebuilds every derived table from `events` alone: truncates them, then replays the events in
 * chain order (slot, position in the block, log line), a batch of whole slots per transaction.
 * Each event is decoded again from its bytes, so a decoder that learned a new event applies it.
 */
export async function rebuild(sql: Sql, log: Log, slotsPerBatch = 500): Promise<{ events: number; skipped: number }> {
  await truncateDerived(sql);
  let after = -1;
  let total = 0;
  let skipped = 0;
  for (;;) {
    const slots = await sql<{ s: string }[]>`select distinct slot as s from events where slot > ${after} order by 1 limit ${slotsPerBatch}`;
    if (!slots.length) break;
    const last = Number(slots[slots.length - 1]!.s);
    const rows = await sql<EventRow[]>`
      select signature, log_index, slot, tx_index, ix_index, block_time, program, instruction, name, raw
      from events where slot > ${after} and slot <= ${last}
      order by slot, tx_index nulls first, signature, log_index`;
    const events = rows.map(fromRow);
    const stats = await sql.begin((tx) => applyEvents(tx, events, log, true));
    total += events.length;
    skipped += stats.skipped;
    after = last;
    log.info("rebuild progress", { slot: last, events: total });
  }
  return { events: total, skipped };
}
