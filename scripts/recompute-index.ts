/**
 * Recomputes the newest report's indexes from the readings the API publishes, with the SDK's method,
 * and checks they are exactly what the signers signed: an index is the method applied to those
 * readings and nothing else.
 *
 *   pnpm recompute                   the API's newest report
 *   pnpm recompute --direct          chain reads from Solana's public endpoint only
 *
 * It asks the API (`GET /v1/trends`, or TREDIO_API) for the run id of its newest report and each
 * trend's readings as that report took them, finds that report's transaction among the registry's
 * recent ones, checks its Ed25519 signatures against the registry's signer set, then measures each
 * reported trend from its published readings at the report's observation time (`measure` in
 * packages/sdk/src/method.ts, the dated method in force then) and compares with the signed index,
 * to 0.01 points. The readings come from the API (a Tredio server); the signed values come from the
 * chain. Signers check the readings themselves at their sources before signing (apps/oracle/src/verify.ts).
 * Exits 1 when an index differs or the report is not found or does not verify.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Signature } from "@solana/kit";
import { checkTransaction, Identifiers, measure, methodAt, type Readings, readRegistry, toIndexUnits } from "@tredio/sdk";
import { readRpc } from "./lib/read-rpc";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const D = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8")) as { accounts: { registry: Address } };
/** #mainnet: the mainnet API. */
const API = process.env.TREDIO_API?.trim() || "https://api.tredio.bid";
/** How far back among the registry's transactions the newest report is looked for. */
const LOOK_BACK = 40;

interface ApiTrend {
  identifier: string;
  number: number;
  assetClass: string;
  updatedAt: number;
  readings: Readings;
}

const rpc = readRpc(CLUSTER, { maxWaitMs: 120_000 });
const registry = D.accounts.registry;
const res = await fetch(`${API}/v1/trends`);
if (!res.ok) {
  console.log(`recompute: ${API}/v1/trends answered ${res.status}`);
  process.exit(1);
}
const api = (await res.json()) as { lastRunId: string | null; trends: ApiTrend[] };
if (!api.lastRunId) {
  console.log("recompute: the API names no report yet");
  process.exit(1);
}
const runId = BigInt(api.lastRunId);
const byNumber = new Map(api.trends.map((t) => [t.number, t]));
const reg = await readRegistry(rpc, registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));

const recent = await rpc.getSignaturesForAddress(registry, { limit: LOOK_BACK }).send();
let found: Awaited<ReturnType<typeof checkTransaction>> = null;
for (const s of recent) {
  if (s.err) continue;
  const t = await checkTransaction(rpc, s.signature as Signature, registry, reg.signers, reg.threshold);
  if (t?.report && t.report.runId === runId) {
    found = t;
    break;
  }
}
if (!found?.report) {
  console.log(`recompute: run ${runId} is not among the registry's last ${LOOK_BACK} transactions (a newer report may have landed; run it again)`);
  process.exit(1);
}
const report = found.report;
const observedAt = Number(report.observedAt);
console.log(`Run ${runId}, observed ${new Date(observedAt * 1000).toISOString()}, transaction ${found.signature}`);
console.log(`  signatures: ${found.payload.signers.length} valid from the registry's set (${reg.threshold} of ${reg.signers.length} needed): ${found.ok ? "verified" : "NOT VERIFIED"}`);
console.log(`  method in force: ${methodAt(observedAt).heldFromSec === null ? "readings fade with age" : "readings held until their source sends a newer one"}`);

const failures: string[] = [];
if (!found.ok) failures.push("the report's signatures do not meet the threshold");
let same = 0;
for (const u of report.updates) {
  const t = byNumber.get(u.number);
  if (!t) {
    failures.push(`trend ${u.number}: not in the API's list`);
    continue;
  }
  if (t.updatedAt !== observedAt) {
    failures.push(`${t.identifier}: the API shows readings as of ${t.updatedAt}, not this report's ${observedAt}`);
    continue;
  }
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
    : `recompute: all ${same} indexes of the newest report equal the method applied to the published readings`,
);
process.exit(failures.length ? 1 : 0);
