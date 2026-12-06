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
 * report), checks each one's Ed25519 signatures against the registry's signer set, measures each
 * trend from its published readings at its report's observation time (`measure` in
 * packages/sdk/src/method.ts, the dated method in force then) and compares with the signed index, to
 * 0.01 points. A report with 25 or more live trends splits over transactions, and a trend that did not
 * change waits for a heartbeat, so the newest report alone may carry a single trend: every live trend
 * is checked at its own latest report. When the API and the chain are read across a new report, it
 * reads both again. The readings come from the API (a Tredio server); the signed values come from the
 * chain. Signers count each reading again at its source before signing (apps/oracle/src/verify.ts).
 * Exits 1 when an index differs, or a live trend's report is not found or does not verify.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Signature } from "@solana/kit";
import { type CheckedTx, checkTransaction, Identifiers, measure, methodAt, type Readings, readRegistry, signaturesOf, toIndexUnits } from "@tredio/sdk";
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
  /** Seconds: the observation time of the trend's latest report, whose readings `readings` are. */
  updatedAt: number | null;
  readings: Readings;
}

const rpc = readRpc(CLUSTER, { maxWaitMs: 120_000 });
const registry = D.accounts.registry;
const reg = await readRegistry(rpc, registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));
const seen = new Map<string, CheckedTx | null>();

async function readApi(): Promise<ApiTrend[]> {
  const res = await fetch(`${API}/v1/trends`);
  if (!res.ok) throw new Error(`${API}/v1/trends answered ${res.status}`);
  return ((await res.json()) as { trends: ApiTrend[] }).trends;
}

/**
 * For each trend, the report transaction that carried its update at its `updatedAt`: the coordinator's
 * own history first, then the registry's (pages of trades between reports), newest first, back to the
 * oldest of those times.
 */
async function reportsOf(trends: ApiTrend[]): Promise<Map<number, CheckedTx>> {
  const want = new Map(trends.map((t) => [t.number, t.updatedAt!]));
  const found = new Map<number, CheckedTx>();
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
      if (!t?.report) continue;
      const observedAt = Number(t.report.observedAt);
      for (const u of t.report.updates) if (want.get(u.number) === observedAt && !found.has(u.number)) found.set(u.number, t);
    }
  }
  return found;
}

let trends: ApiTrend[] = [];
let found = new Map<number, CheckedTx>();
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

const runs = new Map<string, CheckedTx>();
for (const t of found.values()) runs.set(t.signature, t);
const newest = [...runs.values()].sort((a, b) => Number(b.report!.observedAt - a.report!.observedAt));
console.log(`${trends.length} live trends, their latest updates in ${runs.size} report transaction${runs.size === 1 ? "" : "s"}:`);
for (const t of newest) {
  const n = t.report!.updates.filter((u) => found.get(u.number) === t).length;
  console.log(
    `  run ${t.report!.runId}, observed ${new Date(Number(t.report!.observedAt) * 1000).toISOString()}: ${n} trend${n === 1 ? "" : "s"}, ${t.payload.signers.length} valid signatures from the registry's set (${reg.threshold} of ${reg.signers.length} needed): ${t.ok ? "verified" : "NOT VERIFIED"}, ${t.signature}`,
  );
}
const at = newest[0] ? Number(newest[0].report!.observedAt) : Math.floor(Date.now() / 1000);
console.log(`  method in force: ${methodAt(at).heldFromSec === null ? "readings fade with age" : "readings held until their source sends a newer one"}`);

const failures: string[] = [];
for (const t of newest) if (!t.ok) failures.push(`run ${t.report!.runId}: its signatures do not meet the threshold`);
let same = 0;
for (const t of [...trends].sort((a, b) => a.identifier.localeCompare(b.identifier))) {
  const tx = found.get(t.number);
  const u = tx?.report?.updates.find((x) => x.number === t.number);
  if (!tx || !u) {
    failures.push(`${t.identifier}: no report observed at ${t.updatedAt} was found on chain`);
    continue;
  }
  const observedAt = Number(tx.report!.observedAt);
  const readings = Object.fromEntries(Object.entries(t.readings).filter(([, r]) => r)) as Readings;
  const m = measure(readings, t.assetClass === "crypto", observedAt);
  const mine = m.points === null ? null : toIndexUnits(m.points);
  const signed = Number(u.index) / 1e6;
  if (mine === u.index) {
    same++;
    console.log(`  same    ${t.identifier.padEnd(46)} ${signed.toFixed(2).padStart(6)}  from ${m.sources.join(", ")}`);
  } else {
    failures.push(`${t.identifier}: signed ${signed.toFixed(2)}, recomputed ${mine === null ? "nothing (too few sources)" : (Number(mine) / 1e6).toFixed(2)}`);
    console.log(`  DIFFERS ${t.identifier.padEnd(46)} signed ${signed.toFixed(2)}, recomputed ${mine === null ? "-" : (Number(mine) / 1e6).toFixed(2)}`);
  }
}
for (const f of failures.slice(0, 20)) console.log(`  FAIL  ${f}`);
console.log(
  failures.length
    ? `recompute: ${failures.length} problem(s)`
    : `recompute: all ${same} live indexes (each at its latest report, ${runs.size} report transaction${runs.size === 1 ? "" : "s"}) equal the method applied to the published readings`,
);
process.exit(failures.length ? 1 : 0);
