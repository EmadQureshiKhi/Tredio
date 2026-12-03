// What the coordinator asks a signer to sign, and the checks a signer makes before signing.
//
// A signer signs a report only when, by its own reading of the chain and its own computation:
// the bytes are for this registry with a run id above the chain's last one and an observation
// time close to its own clock; every update names a live trend in its slot; and every index equals
// what the index method gives for the readings sent along. It also re-fetches the readings it can
// check against a public API (`spotCheck`) and refuses one that does not match.
import type { Address } from "@solana/kit";
import { getAddressDecoder } from "@solana/kit";
import { toIndexUnits } from "./index-method";
import { measure, type Method, type Readings } from "./method";
import { assetClassOf } from "./plan";
import type { RegistryView } from "@tredio/sdk";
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

const te = new TextEncoder();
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
  identifier: string;
}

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
  r.take(32 + 32 + 16);
  const identifier = td.decode(r.take(r.u8()));
  if (r.at !== bytes.length) throw new Error("trailing bytes");
  return { registry, slot, number, observedAt, index, assetClass, smartMoney, surfacer, identifier };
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

/** How far ahead of the chain's last run id (or the signer's clock, in seconds) a report's run id may go. */
export const MAX_RUN_ID_LEAD = 64n;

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
  const ceiling = (c.chain.lastRunId > BigInt(c.now) ? c.chain.lastRunId : BigInt(c.now)) + MAX_RUN_ID_LEAD;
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
    const m = measure(item.readings, assetClassOf(live.id) === "crypto", r.observedAt, c.method);
    if (m.points === null) return `update ${i}: no reading counts`;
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
  const m = measure(p.readings, cls === "crypto", l.observedAt, c.method);
  if (m.points === null || toIndexUnits(m.points) !== l.index) return "index is not the method's";
  if (cls === "crypto") {
    const confirmed = m.netflowUsd !== null && m.netflowUsd >= c.minConfirmNetflowUsd;
    if (!l.smartMoney || !(confirmed || p.pinned)) return "crypto needs smart-money inflow";
  }
  return null;
}

/** A reading this signer can re-fetch itself from a public API, and what it found. */
export interface SpotCheck {
  source: string;
  claimed: number;
  found: number | null;
}

/** Wikimedia asks automated clients to name themselves with a way to reach them. */
export const WIKIMEDIA_USER_AGENT = "TredioOracleSigner/1.0 (https://tredio.bid; security@tredio.bid)";

/**
 * Views Wikimedia published for an article's day: a finished day's count never changes, so each is
 * fetched once per signer (failures are not kept, so they are tried again next time).
 */
const viewsCache = new Map<string, number>();
const VIEWS_CACHE_MAX = 5_000;

/**
 * Re-fetches Wikipedia views for readings that name their article (`ref`), for the day the
 * reading covers. A mismatch beyond `tolerance` is a reason to refuse; an API failure is not
 * (the check is skipped and counted). Each check waits at most `timeoutMs`, so a slow Wikimedia
 * never holds a signature past the coordinator's wait.
 */
export async function spotCheck(readings: Readings, fetchImpl: typeof fetch, tolerance = 0.25, timeoutMs = 3_000): Promise<{ reason: string | null; checks: SpotCheck[] }> {
  const checks: SpotCheck[] = [];
  const w = readings.wikipedia as (Readings["wikipedia"] & { ref?: { article?: string; project?: string } }) | null | undefined;
  if (w?.ref?.article) {
    const day = new Date((w.observedAt - 1) * 1000);
    const ymd = `${day.getUTCFullYear()}${String(day.getUTCMonth() + 1).padStart(2, "0")}${String(day.getUTCDate()).padStart(2, "0")}`;
    const project = w.ref.project ?? "en.wikipedia";
    const url = `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/${project}/all-access/user/${encodeURIComponent(w.ref.article)}/daily/${ymd}/${ymd}`;
    let found: number | null = viewsCache.get(url) ?? null;
    if (found === null) {
      try {
        const res = await fetchImpl(url, { headers: { "user-agent": WIKIMEDIA_USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) found = ((await res.json()) as { items?: Array<{ views: number }> }).items?.[0]?.views ?? null;
      } catch {
        found = null;
      }
      if (found !== null) {
        if (viewsCache.size >= VIEWS_CACHE_MAX) viewsCache.delete(viewsCache.keys().next().value!);
        viewsCache.set(url, found);
      }
    }
    checks.push({ source: "wikipedia", claimed: w.value, found });
    if (found !== null && Math.abs(found - w.value) > Math.max(10, tolerance * Math.max(found, w.value))) {
      return { reason: `wikipedia views ${w.value} do not match the API's ${found}`, checks };
    }
  }
  return { reason: null, checks };
}

export { te };
