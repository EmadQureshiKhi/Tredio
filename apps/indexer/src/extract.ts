import { decodeEvent } from "./decode";
import type { FollowedProgram, ProgramName } from "./deployments";
import { parseLogs } from "./logs";

/** What the indexer needs of a confirmed transaction (`getTransaction`, JSON encoding). */
export interface TxRecord {
  signature: string;
  slot: number;
  /** Unix seconds, when the cluster knows it. */
  blockTime: number | null;
  /** Position in its block, when the RPC tells (or once resolved from the block). */
  txIndex: number | null;
  failed: boolean;
  logs: string[];
  /** The program of each top-level instruction. */
  topLevelPrograms: string[];
}

/** One Anchor event of a followed program, as stored in `events`. */
export interface ChainEvent {
  signature: string;
  logIndex: number;
  slot: number;
  txIndex: number | null;
  ixIndex: number;
  blockTime: Date | null;
  program: ProgramName;
  instruction: string | null;
  name: string;
  /** Decoded fields (bigint, Uint8Array and base58 strings). */
  data: Record<string, unknown>;
  raw: Uint8Array;
}

export interface Extracted {
  events: ChainEvent[];
  truncated: boolean;
}

/** The events `program` emitted in `tx`, in log order; none for a failed transaction. */
export function extractEvents(tx: TxRecord, program: FollowedProgram): Extracted {
  if (tx.failed) return { events: [], truncated: false };
  const parsed = parseLogs(tx.logs, new Set([program.id]), tx.topLevelPrograms);
  const blockTime = tx.blockTime === null ? null : new Date(tx.blockTime * 1000);
  const events = parsed.data.map((d): ChainEvent => {
    const { name, data } = decodeEvent(program.name, d.bytes);
    return {
      signature: tx.signature,
      logIndex: d.logIndex,
      slot: tx.slot,
      txIndex: tx.txIndex,
      ixIndex: d.ixIndex,
      blockTime,
      program: program.name,
      instruction: d.instruction,
      name,
      data,
      raw: d.bytes,
    };
  });
  return { events, truncated: parsed.truncated };
}

/** A `getTransaction` answer (JSON encoding) as a TxRecord; null when the node does not have it. */
export function toTxRecord(signature: string, res: unknown): TxRecord | null {
  if (!res || typeof res !== "object") return null;
  const r = res as {
    slot: bigint | number;
    blockTime?: bigint | number | null;
    transactionIndex?: number | bigint;
    meta?: { err?: unknown; logMessages?: readonly string[] | null } | null;
    transaction?: { message?: { accountKeys?: readonly string[]; instructions?: readonly { programIdIndex: number | bigint }[] } };
  };
  const keys = r.transaction?.message?.accountKeys ?? [];
  const ixs = r.transaction?.message?.instructions ?? [];
  return {
    signature,
    slot: Number(r.slot),
    blockTime: r.blockTime === null || r.blockTime === undefined ? null : Number(r.blockTime),
    txIndex: r.transactionIndex === undefined || r.transactionIndex === null ? null : Number(r.transactionIndex),
    // A transaction whose status is unknown counts as failed: nothing of it is applied.
    failed: !r.meta || (r.meta.err !== null && r.meta.err !== undefined),
    logs: [...(r.meta?.logMessages ?? [])],
    topLevelPrograms: ixs.map((ix) => String(keys[Number(ix.programIdIndex)] ?? "")),
  };
}
