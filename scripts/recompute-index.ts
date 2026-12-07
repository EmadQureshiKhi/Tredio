/**
 * Recomputes every live trend's latest signed index from the readings the API publishes, with the
 * SDK's method, and checks each is exactly what the signers signed: an index is the method applied to
 * those readings and nothing else.
 *
 *   pnpm recompute                   every live trend's latest report
 *   pnpm recompute --direct          chain reads from Solana's public endpoint only
 *
 * It asks the API (`GET /v1/trends`, or TREDIO_API) for each live trend's readings as its latest report
 * took them and that report's time, then finds the report transactions that carried those updates
 * among the ones the coordinator's key sent (`enclave.coordinator` in deployments/<cluster>.json pays
 * for every report; the registry's own history is searched too, since anyone may submit a signed
 * report; a trend listed since its last report took its index from the listing, which is matched the
 * same way), checks each one's Ed25519 signatures against the registry's signer set, measures each
 * trend from its published readings at its report's observation time (`measure` in
 * packages/sdk/src/method.ts, the dated method in force then, on the scale of the trend's listing time:
 * its slot's `created_at` on chain, which the API's `createdAt` must equal) and compares with the
 * signed index, to 0.01 points. A report with 25 or more live trends splits over transactions, and a trend that did not
 * change waits for a heartbeat, so the newest report alone may carry a single trend: every live trend
 * is checked at its own latest report. When the API and the chain are read across a new report, it
 * reads both again. The readings come from the API (a Tredio server); the signed values come from the
 * chain. Signers count each reading again at its source before signing (apps/oracle/src/verify.ts).
 * Exits 1 when an index differs, or a live trend's report is not found or does not verify.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Signature } from "@solana/kit";
import { type CheckedTx, checkTransaction, decodeListing, Identifiers, measure, methodAt, type Readings, readRegistry, STATUS, signaturesOf, toIndexUnits, wideScale } from "@tredio/sdk";
import { readRpc } from "./lib/read-rpc";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const D = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8")) as { accounts: { registry: Address }; enclave?: { coordinator?: Address } };
/** #mainnet: the mainnet API. */
const API = process.env.TREDIO_API?.trim() || "https://api.tredio.bid";
/** How far back among the coordinator's transactions, then the registry's, the reports are looked for. */
const COORDINATOR_LOOK_BACK = 1_000;
const REGISTRY_LOOK_BACK = 1_000;
/** Reads of the API and the chain, a few seconds apart, before giving up on finding them in step. */
const ATTEMPTS = 4;

interface ApiTrend {
  identifier: string;
  number: number;
  assetClass: string;
  /** Seconds: when the trend was listed (its slot's `created_at`), which decides its scale. */
  createdAt: number;
  /** Seconds: the observation time of the trend's latest report, whose readings `readings` are. */
  updatedAt: number | null;
  readings: Readings;
}

const rpc = readRpc(CLUSTER, { maxWaitMs: 120_000 });
const registry = D.accounts.registry;
const reg = await readRegistry(rpc, registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));
/** Each live trend's listing time on chain (its slot's `created_at`, the listing's signed observation time), by trend number. */
const listedOnChain = new Map(reg.raw.slots.filter((s) => STATUS[s.status]).map((s) => [s.number, Number(s.createdAt)]));
const seen = new Map<string, CheckedTx | null>();

async function readApi(): Promise<ApiTrend[]> {
  const res = await fetch(`${API}/v1/trends`);
  if (!res.ok) throw new Error(`${API}/v1/trends answered ${res.status}`);
  return ((await res.json()) as { trends: ApiTrend[] }).trends;
}

/** The signed value a trend took at its `updatedAt`: an update in a report, or its listing. */
interface Signed {
  tx: CheckedTx;
  kind: "report" | "listing";
  observedAt: number;
  index: bigint;
}

/**
 * For each trend, the report (or listing) transaction that carried its value at its `updatedAt`: the
 * coordinator's own history first, then the registry's (pages of trades between reports), newest
 * first, back to the oldest of those times.
 */
async function reportsOf(trends: ApiTrend[]): Promise<Map<number, Signed>> {
  const want = new Map(trends.map((t) => [t.number, t.updatedAt!]));
  const found = new Map<number, Signed>();
  // A report lands seconds after it is observed.
  const notBefore = Math.min(...want.values()) - 300;
  const lists: Array<[Address, number]> = [...(D.enclave?.coordinator ? [[D.enclave.coordinator, COORDINATOR_LOOK_BACK] as [Address, number]] : []), [registry, REGISTRY_LOOK_BACK]];
  for (const [address, max] of lists) {
    for await (const s of signaturesOf(rpc, address, max, Math.min(max, 1000))) {
      if (found.size === want.size) return found;
      if (s.blockTime !== null && Number(s.blockTime) < notBefore) break;
      if (s.err) continue;
      if (!seen.has(s.signature)) seen.set(s.signature, await checkTransaction(rpc, s.signature as Signature, registry, reg.signers, reg.threshold));
      const t = seen.get(s.signature);
      if (!t?.wellFormed) continue;
      if (t.report) {
        const observedAt = Number(t.report.observedAt);
        for (const u of t.report.updates) if (want.get(u.number) === observedAt && !found.has(u.number)) found.set(u.number, { tx: t, kind: "report", observedAt, index: u.index });
      } else {
        const l = decodeListing(t.payload.bytes);
        const observedAt = l ? Number(l.observedAt) : null;
        if (l && want.get(l.number) === observedAt && !found.has(l.number)) found.set(l.number, { tx: t, kind: "listing", observedAt, index: l.index });
      }
    }
  }
  return found;
}

let trends: ApiTrend[] = [];
let found = new Map<number, Signed>();
let problem = "";
for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
  if (attempt > 1) await new Promise((r) => setTimeout(r, 5_000));
  try {
    trends = (await readApi()).filter((t) => t.updatedAt !== null);
  } catch (e) {
    problem = (e as Error).message;
    continue;
  }
  if (trends.length === 0) {
    problem = "the API lists no reported trend";
    continue;
  }
  found = await reportsOf(trends);
  if (found.size === trends.length) break;
  problem = `${trends.length - found.size} of ${trends.length} live trends' reports were not found on chain`;
}
if (trends.length === 0) {
  console.log(`recompute: ${problem} (tried ${ATTEMPTS} times)`);
  process.exit(1);
}
// A trend listed after the registry was read: read it once more for its listing time.
if (trends.some((t) => !listedOnChain.has(t.number))) {
  const again = await readRegistry(rpc, registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));
  for (const s of again.raw.slots) if (STATUS[s.status]) listedOnChain.set(s.number, Number(s.createdAt));
}

const runs = new Map<string, Signed>();
for (const f of found.values()) if (!runs.has(f.tx.signature)) runs.set(f.tx.signature, f);
const newest = [...runs.values()].sort((a, b) => b.observedAt - a.observedAt);
const failures: string[] = [];
const notes: string[] = [];
console.log(`${trends.length} live trends, their latest signed values in ${runs.size} transaction${runs.size === 1 ? "" : "s"}:`);
for (const f of newest) {
  const t = f.tx;
  const n = [...found.values()].filter((x) => x.tx === t).length;
  const what = f.kind === "report" ? `run ${t.report!.runId}` : "listing";
  // A landed report or listing met the signer set in force when it landed (the program checks it); a key
  // rotated out since leaves it short of today's set, and pnpm audit:index judges it by the set then.
  const inSet = t.payload.signers.filter((k) => reg.signers.includes(k)).length;
  const verdict = t.ok ? "verified" : t.payload.signers.length >= reg.threshold ? `${inSet} of them in today's set, a key rotated out since (pnpm audit:index judges it by the set then)` : "NOT VERIFIED";
  if (!t.ok && t.payload.signers.length >= reg.threshold) notes.push(`${what}: signed before a signer rotation`);
  if (!t.ok && t.payload.signers.length < reg.threshold) failures.push(`${what}: its signatures do not meet the threshold`);
  console.log(`  ${what}, observed ${new Date(f.observedAt * 1000).toISOString()}: ${n} trend${n === 1 ? "" : "s"}, ${t.payload.signers.length} valid signatures (${reg.threshold} of ${reg.signers.length} needed): ${verdict}, ${t.signature}`);
}
const at = newest[0]?.observedAt ?? Math.floor(Date.now() / 1000);
console.log(`  method in force: ${methodAt(at).heldFromSec === null ? "readings fade with age" : "readings held until their source sends a newer one"}`);

let same = 0;
for (const t of [...trends].sort((a, b) => a.identifier.localeCompare(b.identifier))) {
  const f = found.get(t.number);
  if (!f) {
    failures.push(`${t.identifier}: no report or listing observed at ${t.updatedAt} was found on chain`);
    continue;
  }
  const observedAt = f.observedAt;
  // The scale is the listing time's: the chain's (a listing's own observation time, for a trend checked at its listing).
  const onChain = f.kind === "listing" ? f.observedAt : (listedOnChain.get(t.number) ?? null);
  if (onChain !== null && t.createdAt !== onChain) failures.push(`${t.identifier}: the API says it was listed at ${t.createdAt}, the chain at ${onChain}`);
  // Not in either registry read (its slot taken over between them): the API's, said so.
  if (onChain === null) notes.push(`${t.identifier}: listing time from the API, not found in the registry reads`);
  const listedAt = onChain ?? t.createdAt;
  const readings = Object.fromEntries(Object.entries(t.readings).filter(([, r]) => r)) as Readings;
  const m = measure(readings, t.assetClass === "crypto", observedAt, listedAt);
  const mine = m.points === null ? null : toIndexUnits(m.points);
  const signed = Number(f.index) / 1e6;
  if (mine === f.index) {
    same++;
    console.log(`  same    ${t.identifier.padEnd(46)} ${signed.toFixed(2).padStart(6)}  from ${m.sources.join(", ")}${f.kind === "listing" ? " (its listing)" : ""}${wideScale(listedAt) ? " (wider scale)" : ""}`);
  } else {
    failures.push(`${t.identifier}: signed ${signed.toFixed(2)}, recomputed ${mine === null ? "nothing (too few sources)" : (Number(mine) / 1e6).toFixed(2)}`);
    console.log(`  DIFFERS ${t.identifier.padEnd(46)} signed ${signed.toFixed(2)}, recomputed ${mine === null ? "-" : (Number(mine) / 1e6).toFixed(2)}`);
  }
}
for (const f of failures.slice(0, 20)) console.log(`  FAIL  ${f}`);
for (const n of notes) console.log(`  note  ${n}`);
console.log(
  failures.length
    ? `recompute: ${failures.length} problem(s)`
    : `recompute: all ${same} live indexes (each at its latest report or listing, ${runs.size} transaction${runs.size === 1 ? "" : "s"}) equal the method applied to the published readings`,
);
process.exit(failures.length ? 1 : 0);
