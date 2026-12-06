/**
 * Recomputes the newest report's indexes from the readings the API publishes, with the SDK's method,
 * and checks they are exactly what the signers signed: an index is the method applied to those
 * readings and nothing else.
 *
 *   pnpm recompute                   the API's newest report
 *   pnpm recompute --direct          chain reads from Solana's public endpoint only
 *
 * It asks the API (`GET /v1/trends`, or TREDIO_API) for the run id of its newest report and each
 * trend's readings as that report took them, finds that report's transaction among the ones the
 * coordinator's key sent (`enclave.coordinator` in deployments/<cluster>.json pays for every report;
 * the registry's own history is searched too, since anyone may submit a signed report), checks its
 * Ed25519 signatures against the registry's signer set, then measures each reported trend from its
 * published readings at the report's observation time (`measure` in packages/sdk/src/method.ts, the
 * dated method in force then) and compares with the signed index, to 0.01 points. When a newer report
 * lands between the API read and the chain read, it reads both again. The readings come from the API
 * (a Tredio server); the signed values come from the chain. Signers count each reading again at its
 * source before signing (apps/oracle/src/verify.ts).
 * Exits 1 when an index differs or the report is not found or does not verify.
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
/** How far back among the coordinator's transactions, then the registry's, the API's newest report is looked for. */
const COORDINATOR_LOOK_BACK = 200;
const REGISTRY_LOOK_BACK = 1_000;
/** Reads of the API and the chain, a few seconds apart, before giving up on finding them in step. */
const ATTEMPTS = 4;

interface ApiTrend {
  identifier: string;
  number: number;
  assetClass: string;
  updatedAt: number;
  readings: Readings;
}

const rpc = readRpc(CLUSTER, { maxWaitMs: 120_000 });
const registry = D.accounts.registry;
const reg = await readRegistry(rpc, registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));
const seen = new Map<string, CheckedTx | null>();

async function readApi(): Promise<{ lastRunId: string | null; trends: ApiTrend[] }> {
  const res = await fetch(`${API}/v1/trends`);
  if (!res.ok) throw new Error(`${API}/v1/trends answered ${res.status}`);
  return (await res.json()) as { lastRunId: string | null; trends: ApiTrend[] };
}

/** The report transaction for `runId`: the coordinator's own history first, then the registry's (pages of trades between reports). */
async function reportOf(runId: bigint): Promise<CheckedTx | null> {
  const lists: Array<[Address, number]> = [...(D.enclave?.coordinator ? [[D.enclave.coordinator, COORDINATOR_LOOK_BACK] as [Address, number]] : []), [registry, REGISTRY_LOOK_BACK]];
  // Run ids follow the coordinator's clock in milliseconds, and a report lands seconds after it is observed.
  const notBefore = Number(runId / 1000n) - 300;
  for (const [address, max] of lists) {
    for await (const s of signaturesOf(rpc, address, max, Math.min(max, 1000))) {
      if (s.blockTime !== null && Number(s.blockTime) < notBefore) break;
      if (s.err) continue;
      if (!seen.has(s.signature)) seen.set(s.signature, await checkTransaction(rpc, s.signature as Signature, registry, reg.signers, reg.threshold));
      const t = seen.get(s.signature);
      if (!t?.report) continue;
      if (t.report.runId === runId) return t;
      // Reports come newest first: once past the run, it is not in this list.
      if (t.report.runId < runId) break;
    }
  }
  return null;
}

let api: { lastRunId: string | null; trends: ApiTrend[] } = { lastRunId: null, trends: [] };
let found: CheckedTx | null = null;
let problem = "";
for (let attempt = 1; attempt <= ATTEMPTS && !found; attempt++) {
  if (attempt > 1) await new Promise((r) => setTimeout(r, 5_000));
  try {
    api = await readApi();
  } catch (e) {
    problem = (e as Error).message;
    continue;
  }
  if (!api.lastRunId) {
    problem = "the API names no report yet";
    continue;
  }
  const t = await reportOf(BigInt(api.lastRunId));
  const observedAt = t?.report ? Number(t.report.observedAt) : null;
  const byNumber = new Map(api.trends.map((x) => [x.number, x]));
  // The API answers for one report at a time; a trend it shows at another report's time means a report landed in between.
  if (t?.report && t.report.updates.every((u) => byNumber.get(u.number)?.updatedAt === observedAt)) found = t;
  else problem = t ? `the API's trends were not all at run ${api.lastRunId} when read` : `run ${api.lastRunId} was not found on chain yet`;
}
if (!found?.report) {
  console.log(`recompute: ${problem} (tried ${ATTEMPTS} times)`);
  process.exit(1);
}
const byNumber = new Map(api.trends.map((t) => [t.number, t]));
const runId = found.report.runId;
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
    : `recompute: ${same === 1 ? "the one index of the newest report equals" : `all ${same} indexes of the newest report equal`} the method applied to the published readings`,
);
process.exit(failures.length ? 1 : 0);
