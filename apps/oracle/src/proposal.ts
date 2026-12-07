// What the coordinator asks a signer to sign, and the checks a signer makes on the bytes before it
// counts the readings again itself (verify.ts).
//
// A signer signs a report only when, by its own reading of the chain and its own computation:
// the bytes are for this registry with a run id above the chain's last one and an observation
// time close to its own clock; every update names a live trend in its slot; every index equals
// what the index method gives for the readings sent along, on the scale of the trend's listing
// time as this signer reads it from the registry; and its own counts of those readings agree
// (verify.ts).
import type { Address } from "@solana/kit";
import { getAddressDecoder } from "@solana/kit";
import { measure, type Method, type Readings, type RegistryView, toIndexUnits } from "@tredio/sdk";
import { assetClassOf } from "./plan";
import { ASSET_CLASSES } from "./types";

export interface ReportItem {
  slot: number;
  number: number;
  id: string;
  readings: Readings;
}

export interface ReportProposal {
  kind: "report";
  /** The exact bytes to sign, base64. */
  bytes: string;
  items: ReportItem[];
}

export interface ListingProposal {
  kind: "listing";
  bytes: string;
  readings: Readings;
  /** An admin kept this topic: a crypto listing then needs no smart-money inflow. */
  pinned: boolean;
}

export type Proposal = ReportProposal | ListingProposal;

const td = new TextDecoder();
const addr = getAddressDecoder();

class Reader {
  at = 0;
  constructor(readonly b: Uint8Array) {}
  take(n: number) {
    if (this.at + n > this.b.length) throw new Error("short");
    const s = this.b.slice(this.at, this.at + n);
    this.at += n;
    return s;
  }
  u8() {
    return this.take(1)[0]!;
  }
  private view(n: number) {
    const s = this.take(n);
    return new DataView(s.buffer, s.byteOffset, s.byteLength);
  }
  u32() {
    return this.view(4).getUint32(0, true);
  }
  u64() {
    return this.view(8).getBigUint64(0, true);
  }
  i64() {
    return this.view(8).getBigInt64(0, true);
  }
}

export interface ParsedReport {
  registry: Address;
  runId: bigint;
  observedAt: number;
  updates: Array<{ slot: number; number: number; index: bigint }>;
}

export function parseReport(bytes: Uint8Array): ParsedReport {
  const r = new Reader(bytes);
  if (td.decode(r.take(16)) !== "tredio/report/v1") throw new Error("not a report");
  const registry = addr.decode(r.take(32));
  const runId = r.u64();
  const observedAt = Number(r.i64());
  const n = r.u8();
  const updates = Array.from({ length: n }, () => ({ slot: r.u8(), number: r.u32(), index: r.u64() }));
  if (r.at !== bytes.length) throw new Error("trailing bytes");
  return { registry, runId, observedAt, updates };
}

export interface ParsedListing {
  registry: Address;
  slot: number;
  number: number;
  observedAt: number;
  index: bigint;
  assetClass: number;
  smartMoney: boolean;
  surfacer: Address;
  /** SHA-256 (hex) of the AI review's request and response bodies, or null when the listing records none. */
  reviewRequestHash: string | null;
  reviewResponseHash: string | null;
  /** Ticker of the asset behind it, or null. */
  asset: string | null;
  identifier: string;
}

const hexOrNull = (b: Uint8Array) => (b.some((x) => x !== 0) ? Buffer.from(b).toString("hex") : null);

export function parseListing(bytes: Uint8Array): ParsedListing {
  const r = new Reader(bytes);
  if (td.decode(r.take(17)) !== "tredio/listing/v1") throw new Error("not a listing");
  const registry = addr.decode(r.take(32));
  const slot = r.u8();
  const number = r.u32();
  const observedAt = Number(r.i64());
  const index = r.u64();
  const assetClass = r.u8();
  const smartMoney = r.u8() === 1;
  const surfacer = addr.decode(r.take(32));
  const reviewRequestHash = hexOrNull(r.take(32));
  const reviewResponseHash = hexOrNull(r.take(32));
  const asset = td.decode(r.take(16)).replace(/\0+$/, "") || null;
  const identifier = td.decode(r.take(r.u8()));
  if (r.at !== bytes.length) throw new Error("trailing bytes");
  return { registry, slot, number, observedAt, index, assetClass, smartMoney, surfacer, reviewRequestHash, reviewResponseHash, asset, identifier };
}

export interface CheckContext {
  registry: Address;
  chain: RegistryView;
  /** The signer's own clock, unix seconds. */
  now: number;
  method: Method;
  /** How far an observation time may be from the signer's clock; the chain's own limits (its parameters) apply too. */
  maxSkewSec: number;
  minConfirmNetflowUsd: number;
}

/**
 * Run ids track the clock in milliseconds (the registry's ids are millisecond-scale), and a report's run
 * id may be at most this far ahead of the chain's last run id or the signer's clock: two minutes, so a
 * coordinator whose clock runs a little ahead is still signed for.
 */
export const MAX_RUN_ID_LEAD = 120_000n;
/** A signer's clock (unix seconds) as a run id. */
export const runIdClock = (nowSec: number): bigint => BigInt(Math.floor(nowSec)) * 1000n;

/**
 * When the trend in `slot` was listed (unix seconds), which decides its scale (the SDK's `measure`):
 * its listing's observation time, which the registry keeps as the slot's `created_at`. Read from the
 * registry the caller read itself, never from a proposal. Null when the slot does not hold trend `number`.
 */
export function listedAtOf(chain: Pick<RegistryView, "raw">, slot: number, number: number): number | null {
  const s = chain.raw.slots?.[slot];
  return s && s.number === number ? Number(s.createdAt) : null;
}

/**
 * An observation time within the signer's clock and the program's own window: no further ahead than
 * the program's `maxFutureSkew` (bytes it would refuse are never signed), no older than `maxReportAge`.
 */
function timeProblem(observedAt: number, c: CheckContext): string | null {
  const ahead = Math.min(c.maxSkewSec, c.chain.params.maxFutureSkew || c.maxSkewSec);
  const behind = Math.min(c.maxSkewSec, c.chain.params.maxReportAge || c.maxSkewSec);
  if (observedAt - c.now > ahead || c.now - observedAt > behind) return "observation time too far from this signer's clock";
  return null;
}

/** Null when the signer may sign, else why not. */
export function checkReport(p: ReportProposal, c: CheckContext): string | null {
  let r: ParsedReport;
  try {
    r = parseReport(Buffer.from(p.bytes, "base64"));
  } catch (e) {
    return `malformed: ${(e as Error).message}`;
  }
  if (r.registry !== c.registry) return "another registry";
  if (r.runId <= c.chain.lastRunId) return "run id not above the chain's";
  // The registry keeps the highest run id for good: a far-ahead one would make every later report stale.
  const clock = runIdClock(c.now);
  const ceiling = (c.chain.lastRunId > clock ? c.chain.lastRunId : clock) + MAX_RUN_ID_LEAD;
  if (r.runId > ceiling) return "run id too far ahead of the chain's and the clock";
  const time = timeProblem(r.observedAt, c);
  if (time) return time;
  if (r.updates.length === 0) return "a report with no updates";
  if (r.updates.length !== p.items.length) return "items do not match the updates";
  for (let i = 0; i < r.updates.length; i++) {
    const u = r.updates[i]!;
    const item = p.items[i]!;
    if (item.slot !== u.slot || item.number !== u.number) return `item ${i} does not match its update`;
    const live = c.chain.trends.find((t) => t.slot === u.slot && t.number === u.number);
    if (!live || live.status === "retired") return `update ${i}: no live trend ${u.number} in slot ${u.slot}`;
    if (live.id !== item.id) return `update ${i}: identifier differs from the chain's`;
    const listedAt = listedAtOf(c.chain, u.slot, u.number);
    if (listedAt === null) return `update ${i}: no listing time for trend ${u.number} in slot ${u.slot}`;
    const m = measure(item.readings, assetClassOf(live.id) === "crypto", r.observedAt, listedAt, c.method);
    if (m.points === null) return `update ${i}: fewer live sources than the method needs`;
    if (toIndexUnits(m.points) !== u.index) return `update ${i}: index ${u.index} is not the method's ${toIndexUnits(m.points)}`;
  }
  return null;
}

export function checkListing(p: ListingProposal, c: CheckContext): string | null {
  let l: ParsedListing;
  try {
    l = parseListing(Buffer.from(p.bytes, "base64"));
  } catch (e) {
    return `malformed: ${(e as Error).message}`;
  }
  if (l.registry !== c.registry) return "another registry";
  if (l.number !== c.chain.nextNumber) return "not the next trend number";
  if (!c.chain.freeSlots.includes(l.slot)) return "slot not free";
  const time = timeProblem(l.observedAt, c);
  if (time) return time;
  if (c.chain.trends.some((t) => t.id === l.identifier && t.status !== "retired")) return "already live";
  const cls = assetClassOf(l.identifier);
  if (ASSET_CLASSES[l.assetClass] !== cls) return "asset class does not match the identifier";
  // A listing's observation time becomes the slot's `created_at`, so it is the new trend's listing time.
  const m = measure(p.readings, cls === "crypto", l.observedAt, l.observedAt, c.method);
  if (m.points === null || toIndexUnits(m.points) !== l.index) return "index is not the method's";
  if (cls === "crypto") {
    const confirmed = m.netflowUsd !== null && m.netflowUsd >= c.minConfirmNetflowUsd;
    if (!l.smartMoney || !(confirmed || p.pinned)) return "crypto needs smart-money inflow";
  }
  return null;
}
