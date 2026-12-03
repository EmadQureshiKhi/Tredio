// The registry as the oracle reads it: live trends with their identifiers, the last run id, the
// next trend number and the free slots.
import type { Address, Rpc, SolanaRpcApi } from "@solana/kit";
import { pdas } from "./pdas";
import * as tredio from "./generated/tredio";

export type Status = "active" | "cooling" | "retired";
export const STATUS: Record<number, Status> = { 1: "active", 2: "cooling", 3: "retired" };

/** A trend as the registry holds it. */
export interface Trend {
  slot: number;
  number: number;
  id: string;
  status: Status;
  /** Index in units (6 decimals). */
  index: number;
  /** Unix seconds of the last observation. */
  updated_at: number;
  status_since: number;
}

export const SLOTS = 64;
/** A retired trend keeps its slot this long before a listing may take it (the program's rule). */
export const SLOT_REUSE_AFTER = 10 * 86_400;

export interface LiveTrend extends Trend {
  /** Registered series expiries at or before now: the next observation settles them. */
  pendingDue: number;
}

export interface RegistryView {
  params: { stalenessLimit: number; staleRetireWindow: number; retireWindow: number; settlementTolerance: number };
  lastRunId: bigint;
  nextNumber: number;
  signers: string[];
  threshold: number;
  trends: LiveTrend[];
  /** Slots a listing may take now, lowest first. */
  freeSlots: number[];
  /** The decoded account, for anything else (history, settlements). */
  raw: tredio.Registry;
}

/** Identifiers never change for a trend number, so they are read once. */
export class Identifiers {
  private byNumber = new Map<number, string>();
  constructor(private readonly rpc: Rpc<SolanaRpcApi>) {}
  async get(number: number): Promise<string> {
    const hit = this.byNumber.get(number);
    if (hit) return hit;
    const t = await tredio.fetchTrend(this.rpc, await pdas.trend(number));
    this.byNumber.set(number, t.data.identifier);
    return t.data.identifier;
  }
}

export async function readRegistry(rpc: Rpc<SolanaRpcApi>, registry: Address, ids: Identifiers, now: number): Promise<RegistryView> {
  const r = (await tredio.fetchRegistry(rpc, registry)).data;
  const trends: LiveTrend[] = [];
  const freeSlots: number[] = [];
  for (let slot = 0; slot < r.slots.length; slot++) {
    const s = r.slots[slot]!;
    const status = STATUS[s.status];
    if (!status || (status === "retired" && now - Number(s.statusSince) >= SLOT_REUSE_AFTER)) {
      freeSlots.push(slot);
      if (!status) continue;
    }
    const pending = s.pending.slice(0, s.pendingCount).map(Number);
    trends.push({
      slot,
      number: s.number,
      id: await ids.get(s.number),
      status,
      index: Number(s.index),
      updated_at: Number(s.updatedAt),
      status_since: Number(s.statusSince),
      pendingDue: pending.filter((e) => e <= now).length,
    });
  }
  const p = r.params;
  return { params: { stalenessLimit: Number(p.stalenessLimit), staleRetireWindow: Number(p.staleRetireWindow), retireWindow: Number(p.retireWindow), settlementTolerance: Number(p.settlementTolerance) }, raw: r, lastRunId: r.lastRunId, nextNumber: r.nextNumber, signers: r.signers.slice(0, r.signerCount), threshold: r.threshold, trends, freeSlots };
}
