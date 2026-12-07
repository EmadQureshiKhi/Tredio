// The registry as the oracle reads it: live trends with their identifiers, the last run id, the
// next trend number and the free slots.
import { type Address, assertAccountExists, fetchEncodedAccount, type GetAccountInfoApi, type ReadonlyUint8Array, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { type RegistryExtension, registryExtensionOf } from "./extension";
import { DEFAULT_FAIR_PARAMS_WAD, fairParamsFloat } from "./fair-exact";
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
/** Settlements a trend holds for series that have not settled; opening another series waits for one to settle (`SETTLED_LEN`). */
export const SETTLED_LEN = 32;
/** A settlement stored before the program counted its series is kept this long after its expiry (`LEGACY_HOLD`). */
export const LEGACY_HOLD = 9 * 86_400;
const SETTLED_FINAL = 1;

/** Whether a series may still read this stored settlement (the program's `Settled::is_live`). */
export function settlementLive(e: tredio.Settled, now: number): boolean {
  if (e.state === 0) return false;
  return e.held === 1 ? e.refs > 0 : now < Number(e.expiry) + LEGACY_HOLD;
}

/** Series of a trend that may still read a settlement: expiries waiting for their observation and stored settlements still held (`live_settlements`). */
export function liveSettlements(slot: tredio.Slot, now: number): number {
  return slot.pendingCount + slot.settled.filter((e) => settlementLive(e, now)).length;
}

/**
 * The settlement of a series of `expiry` in its trend's slot, as `settle_series` reads it: the
 * stored value, or a retired trend's final index from its retirement on. Not finalized means the
 * series waits for its observation (and voids two days after its expiry without one).
 */
export function settlementOf(slot: tredio.Slot, expiry: bigint | number): { finalized: boolean; value: bigint } {
  const e = BigInt(expiry);
  const stored = slot.settled.find((x) => x.expiry === e && x.state === SETTLED_FINAL);
  if (stored) return { finalized: true, value: stored.value };
  if (slot.status === 3 && slot.statusSince <= e) return { finalized: true, value: slot.index };
  return { finalized: false, value: 0n };
}

/** Whether a listing may take `slot` now: empty, or retired long enough ago with every series of its trend settled. */
export function slotFree(slot: tredio.Slot, now: number): boolean {
  if (!STATUS[slot.status]) return true;
  return slot.status === 3 && now - Number(slot.statusSince) >= SLOT_REUSE_AFTER && !slot.settled.some((e) => settlementLive(e, now));
}

export interface LiveTrend extends Trend {
  /** Registered series expiries at or before now: the next observation settles them. */
  pendingDue: number;
}

export interface RegistryView {
  /** The program's parameters; `maxFutureSkew` and `maxReportAge` bound a report's observation time against the chain's clock. */
  params: { stalenessLimit: number; staleRetireWindow: number; retireWindow: number; settlementTolerance: number; maxFutureSkew: number; maxReportAge: number };
  lastRunId: bigint;
  nextNumber: number;
  signers: string[];
  threshold: number;
  trends: LiveTrend[];
  /** Slots a listing may take now, lowest first. */
  freeSlots: number[];
  /** The decoded account, for anything else (history, settlements). */
  raw: tredio.Registry;
  /**
   * The registry's extension (the enclave rule, the fair-value parameters, each trend's anchor), or null
   * before `resize_registry`: then the rule is off and the model runs on today's constants.
   */
  ext?: RegistryExtension | null;
}

/** What a trend's listing recorded and never changes: its identifier, the asset's ticker and the AI review's hashes. */
export interface TrendListing {
  identifier: string;
  assetClass: number;
  /** Ticker of the asset behind it (crypto), or null. */
  asset: string | null;
  /** SHA-256 (hex) of the AI review's request and response bodies, or null when the listing recorded none. */
  reviewRequestHash: string | null;
  reviewResponseHash: string | null;
}

const hexOrNull = (b: ReadonlyUint8Array) => (b.some((x) => x !== 0) ? Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("") : null);

/** The listing fields of a trend account. */
export function trendListingOf(t: tredio.Trend): TrendListing {
  const asset = new TextDecoder().decode(Uint8Array.from(t.asset)).replace(/\0+$/, "");
  return { identifier: t.identifier, assetClass: t.assetClass, asset: asset || null, reviewRequestHash: hexOrNull(t.reviewRequestHash), reviewResponseHash: hexOrNull(t.reviewResponseHash) };
}

/** Identifiers (and the rest of a listing) never change for a trend number, so they are read once. */
export class Identifiers {
  private byNumber = new Map<number, TrendListing>();
  constructor(private readonly rpc: Rpc<SolanaRpcApi>) {}
  async get(number: number): Promise<string> {
    return (await this.listing(number)).identifier;
  }
  async listing(number: number): Promise<TrendListing> {
    const hit = this.byNumber.get(number);
    if (hit) return hit;
    const t = await tredio.fetchTrend(this.rpc, await pdas.trend(number), { commitment: "confirmed" });
    const listing = trendListingOf(t.data);
    this.byNumber.set(number, listing);
    return listing;
  }
  /** Reads the trends of `numbers` not known yet, 100 to a request, so a cold start costs a few requests, not one per trend. */
  async prefetch(numbers: readonly number[]): Promise<void> {
    const missing = [...new Set(numbers)].filter((n) => !this.byNumber.has(n));
    for (let i = 0; i < missing.length; i += 100) {
      const chunk = missing.slice(i, i + 100);
      const accounts = await tredio.fetchAllTrend(this.rpc, await Promise.all(chunk.map((n) => pdas.trend(n))), { commitment: "confirmed" });
      accounts.forEach((a, k) => this.byNumber.set(chunk[k]!, trendListingOf(a.data)));
    }
  }
}

/**
 * The registry account and its extension (null before `resize_registry`), from one read; `fair` is the
 * fair-value model's parameters in force, for the floating-point model (`upProbability`), and
 * `fairWad` for the exact one (`fairUpUsdc`).
 */
export async function fetchRegistryWithExtension(rpc: Rpc<GetAccountInfoApi>, registry: Address, commitment: "processed" | "confirmed" | "finalized" = "confirmed") {
  const encoded = await fetchEncodedAccount(rpc, registry, { commitment });
  assertAccountExists(encoded);
  const ext = registryExtensionOf(encoded.data as Uint8Array);
  const fairWad = ext?.fair ?? DEFAULT_FAIR_PARAMS_WAD;
  return { data: tredio.decodeRegistry(encoded).data, ext, fairWad, fair: fairParamsFloat(fairWad) };
}

/**
 * Reads the registry at `confirmed`, so a listing or report that just landed counts at once (a
 * second listing in the same run needs the next number the first one took).
 */
export async function readRegistry(rpc: Rpc<SolanaRpcApi>, registry: Address, ids: Identifiers, now: number): Promise<RegistryView> {
  const { data: r, ext } = await fetchRegistryWithExtension(rpc, registry);
  await ids.prefetch(r.slots.filter((s) => STATUS[s.status]).map((s) => s.number));
  const trends: LiveTrend[] = [];
  const freeSlots: number[] = [];
  for (let slot = 0; slot < r.slots.length; slot++) {
    const s = r.slots[slot]!;
    const status = STATUS[s.status];
    if (slotFree(s, now)) freeSlots.push(slot);
    if (!status) continue;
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
  return {
    params: {
      stalenessLimit: Number(p.stalenessLimit),
      staleRetireWindow: Number(p.staleRetireWindow),
      retireWindow: Number(p.retireWindow),
      settlementTolerance: Number(p.settlementTolerance),
      maxFutureSkew: Number(p.maxFutureSkew),
      maxReportAge: Number(p.maxReportAge),
    },
    raw: r, ext, lastRunId: r.lastRunId, nextNumber: r.nextNumber, signers: r.signers.slice(0, r.signerCount), threshold: r.threshold, trends, freeSlots };
}
