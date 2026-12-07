/**
 * The public audit of the attention index: anyone can run it, with no key, against the chain alone.
 *
 *   pnpm audit:index                 the last 24 hours
 *   pnpm audit:index --hours 168     a longer window
 *   pnpm audit:index --out audit.json
 *
 * It finds the oracle's report and listing transactions (every transaction the newest report's fee
 * payer sent, then the registry's own history around any checkpoint those do not explain), verifies every Ed25519 signature over the exact bytes the
 * registry received, and checks that:
 * - each report and listing carries a threshold of distinct members of the signer set in force at
 *   its slot, and names this registry (the admin's set_signers transactions are replayed, so a
 *   report from before a change is judged by the set it was sent to);
 * - run ids only increase, and each report's observation time is not after the block it landed in
 *   (beyond the registry's allowed skew);
 * - every checkpoint the registry keeps for a live trend comes from one of the reports found.
 * SOLANA_CLUSTER picks the cluster (devnet). Reads go through Tredio's read-only relay, then Solana's public endpoint;
 * `--direct` reads only the public endpoint, and HELIUS_API_KEYS or SOLANA_RPC_URLS use those providers (scripts/lib/read-rpc.ts).
 * Exits 1 when a check fails.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Signature } from "@solana/kit";
import { type CheckedTx, checkTransaction, Identifiers, meetsThreshold, readRegistry, type SignerSetChange, signaturesOf, signerChangeIn, tredio } from "@tredio/sdk";
import { readRpc } from "./lib/read-rpc";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const D = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8")) as { accounts: { registry: Address; config: Address }; roles?: { formerAdmins?: string[] } };
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const hours = Number(arg("--hours") ?? 24);
const out = arg("--out");
/** Seconds a report's observation may run ahead of its block (the registry's future skew). */
const FUTURE_SKEW = 60;

// The public endpoint answers bursts with 429: wait it out (up to three minutes a call) rather than drop a transaction.
const rpc = readRpc(CLUSTER, { maxWaitMs: 180_000 });
const now = Math.floor(Date.now() / 1000);
const since = now - hours * 3600;
const registry = D.accounts.registry;
const reg = await readRegistry(rpc, registry, new Identifiers(rpc), now);

/** Transactions the audit could not read: each is a failure, never a silent skip. */
const unreadable: string[] = [];

/** Fetches transactions a few at a time and keeps those that carry a report or listing. */
async function checkAll(signatures: Signature[]): Promise<CheckedTx[]> {
  const found: CheckedTx[] = [];
  for (let i = 0; i < signatures.length; i += 6) {
    const batch = await Promise.all(
      signatures.slice(i, i + 6).map((s) =>
        checkTransaction(rpc, s, registry, reg.signers, reg.threshold).catch((e) => {
          unreadable.push(`${s}: could not be read (${String((e as Error)?.message ?? e).slice(0, 80)})`);
          return null;
        }),
      ),
    );
    for (const c of batch) if (c) found.push(c);
  }
  return found;
}

// 0. The signer sets in force over the window. Only the admin changes them, so every change is a
// transaction both an admin and the registry appear in: walk the registry's history back through the
// window, fetch only the transactions an admin also appears in (the config's admin now, the multisig's
// vault whose execute carries the call, and the admins before it, `roles.formerAdmins`), and if the set
// changed inside the window, keep walking back to the change that was in force when the window opened.
const admins = [...new Set([(await tredio.fetchConfig(rpc, D.accounts.config)).data.admin as string, ...((D.roles?.formerAdmins ?? []) as string[])])];
const adminSigs = new Set<string>();
const adminWalks = admins.map((a) => ({ pages: signaturesOf(rpc, a as Address, 500_000), reached: Number.POSITIVE_INFINITY }));
async function adminBack(to: number) {
  for (const w of adminWalks) {
    while (w.reached >= to) {
      const n = await w.pages.next();
      if (n.done) {
        w.reached = Number.NEGATIVE_INFINITY;
        break;
      }
      if (!n.value.err) adminSigs.add(n.value.signature);
      if (n.value.blockTime !== null) w.reached = Number(n.value.blockTime);
    }
  }
}
const changes: SignerSetChange[] = [];
for await (const s of signaturesOf(rpc, registry, 500_000)) {
  const t = s.blockTime === null ? now : Number(s.blockTime);
  if (t < since && (changes.length === 0 || changes.some((c) => (c.blockTime ?? now) < since))) break;
  await adminBack(t);
  if (s.err || !adminSigs.has(s.signature)) continue;
  const c = await signerChangeIn(rpc, s.signature, registry);
  if (c) changes.push(c);
}
changes.sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
/** The sets a transaction at `slot` may have been checked against: the one in force before it, and any installed in that same slot. */
function setsAt(slot: bigint): Array<{ signers: readonly string[]; threshold: number }> {
  if (changes.length === 0) return [{ signers: reg.signers, threshold: reg.threshold }];
  const before = changes.filter((c) => c.slot < slot).at(-1);
  return [...(before ? [before] : []), ...changes.filter((c) => c.slot === slot)];
}
const judged = (t: CheckedTx) => setsAt(t.slot).some((set) => meetsThreshold(t, set.signers, set.threshold));
const inForce = (t: CheckedTx) => setsAt(t.slot).map((set) => `${set.threshold} of ${set.signers.length}`).join(" or ") || "no known set";

// 1. The newest report names who pays for reports; trades also read the registry, so look a few pages back.
let submitter: Address | null = null;
const recent: Signature[] = [];
for await (const s of signaturesOf(rpc, registry, 1000, 250)) {
  if (!s.err) recent.push(s.signature);
}
for (let i = 0; i < recent.length && !submitter; i += 25) submitter = (await checkAll(recent.slice(i, i + 25)))[0]?.feePayer ?? null;
if (!submitter) {
  console.log("audit: no report among the registry's recent transactions");
  process.exit(1);
}

// 2. Everything that payer sent in the window.
const theirs: Signature[] = [];
for await (const s of signaturesOf(rpc, submitter, 20_000)) {
  if (s.blockTime !== null && Number(s.blockTime) < since) break;
  if (!s.err) theirs.push(s.signature);
}
const txs = await checkAll(theirs);

// 3. Anyone may submit a signed report, so checkpoints no report above explains are looked up in the
// registry's own history around their time.
type Checkpoint = { trend: number; at: number; run: bigint };
const checkpoints: Checkpoint[] = [];
for (const slot of reg.raw.slots) {
  if (slot.number === 0) continue;
  for (let k = 0; k < slot.historyLen; k++) {
    const c = slot.history[(slot.historyHead + k) % slot.history.length]!;
    // Listings (run 0) are checked as listings. A checkpoint records its report's observation time, which is never after
    // its block by more than FUTURE_SKEW, so any checkpoint past since + FUTURE_SKEW came from a transaction in the window.
    if (c.run !== 0n && Number(c.at) >= since + FUTURE_SKEW) checkpoints.push({ trend: slot.number, at: Number(c.at), run: c.run });
  }
}
const explained = () => new Set(txs.filter((t) => t.report).map((t) => t.report!.runId));
const missing = () => checkpoints.filter((c) => !explained().has(c.run));
if (missing().length) {
  const windows = missing().map((c) => [c.at - 120, c.at + 900] as const);
  const known = new Set(txs.map((t) => t.signature));
  const candidates: Signature[] = [];
  const earliest = Math.min(...windows.map((w) => w[0]));
  for await (const s of signaturesOf(rpc, registry, 50_000)) {
    const t = s.blockTime === null ? null : Number(s.blockTime);
    if (t !== null && t < earliest) break;
    if (!s.err && t !== null && !known.has(s.signature) && windows.some(([a, b]) => t >= a && t <= b)) candidates.push(s.signature);
  }
  txs.push(...(await checkAll(candidates)));
}
txs.sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0));
const reports = txs.filter((t) => t.payload.kind === "report");
const listings = txs.filter((t) => t.payload.kind === "listing");

const failures: string[] = [];
for (const t of txs) if (!judged(t)) failures.push(`${t.signature}: ${t.payload.signers.length} valid signatures, not a threshold of the set in force (${inForce(t)}), ${t.payload.invalid} invalid`);
let last = -1n;
for (const r of reports) {
  const run = r.report!.runId;
  if (run <= last) failures.push(`${r.signature}: run ${run} after run ${last}`);
  last = run > last ? run : last;
  if (r.blockTime !== null && Number(r.report!.observedAt) > r.blockTime + FUTURE_SKEW) failures.push(`${r.signature}: observed ${r.report!.observedAt}, after its block at ${r.blockTime}`);
}
// Checkpoints inside the window must each come from a report found here.
const runs = explained();
const covered = checkpoints.filter((c) => runs.has(c.run)).length;
const unexplained = checkpoints.filter((c) => !runs.has(c.run)).map((c) => `trend ${c.trend} checkpoint at ${c.at} (run ${c.run})`);
// A report recorded through another program's CPI would leave such a checkpoint (the program refuses those since the
// 2026-12-04 release: auth.rs this_instruction); scripts/cpi-history.ts looks for any in the registry's history.
failures.push(...unexplained.map((u) => `${u} matches no report found (a report sent through another program would look like this)`));
failures.push(...unreadable);

const signerCounts = new Map<string, number>();
for (const t of txs) for (const s of t.payload.signers) signerCounts.set(s, (signerCounts.get(s) ?? 0) + 1);
const windowChanges = changes.filter((c) => (c.blockTime ?? now) >= since);
const everyMember = [...new Set([...changes.flatMap((c) => c.signers), ...reg.signers])];
const summary = {
  cluster: CLUSTER,
  registry,
  window: { from: new Date(since * 1000).toISOString(), to: new Date(now * 1000).toISOString() },
  signerSet: reg.signers,
  threshold: reg.threshold,
  signerSetChanges: windowChanges.map((c) => ({ signature: c.signature, at: c.blockTime === null ? null : new Date(c.blockTime * 1000).toISOString(), signers: c.signers, threshold: c.threshold })),
  submitters: [...new Set(txs.map((t) => t.feePayer))],
  reports: reports.length,
  listings: listings.length,
  updates: reports.reduce((a, r) => a + r.report!.updates.length, 0),
  checkpointsMatched: covered,
  signedBy: Object.fromEntries(everyMember.map((s) => [s, signerCounts.get(s) ?? 0])),
  // Reports the registry accepted without the enclave rule's attested signer (its FallbackReport event):
  // valid, held within the fallback bound, and named here so a reader can see when the enclave was silent.
  fallbackReports: reports.filter((r) => r.fallback).map((r) => ({ signature: r.signature, runId: r.report!.runId, at: r.blockTime === null ? null : new Date(r.blockTime * 1000).toISOString(), signers: r.payload.signers })),
  enclaveRule: reg.ext?.attested ? { attested: reg.ext.attested, fallbackAfter: reg.ext.fallbackAfter, fallbackMaxMoveBps: reg.ext.fallbackMaxMoveBps } : null,
  failures,
  firstReport: reports[0]?.signature ?? null,
  lastReport: reports.at(-1)?.signature ?? null,
};
if (out) writeFileSync(out, `${JSON.stringify(summary, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
console.log(`Audit of the attention index on ${CLUSTER}, ${summary.window.from} to ${summary.window.to}`);
console.log(`  ${reports.length} reports (${summary.updates} index updates) and ${listings.length} listings, paid by ${summary.submitters.join(", ")}`);
console.log(`  signer set ${reg.threshold} of ${reg.signers.length}; signatures per signer: ${everyMember.map((s) => `${s.slice(0, 6)} ${signerCounts.get(s) ?? 0}`).join(", ")}`);
for (const c of windowChanges) console.log(`  signer set changed to ${c.threshold} of ${c.signers.length} at ${c.blockTime === null ? `slot ${c.slot}` : new Date(c.blockTime * 1000).toISOString()} (${c.signature.slice(0, 20)}...); earlier reports are judged by the set before it`);
console.log(`  ${covered} registry checkpoints in the window, each from a verified report`);
if (summary.enclaveRule) console.log(`  enclave rule on: ${summary.enclaveRule.attested.slice(0, 6)} signs every report, or after ${summary.enclaveRule.fallbackAfter} s of silence a fallback report moves each trend at most ${summary.enclaveRule.fallbackMaxMoveBps / 100}% from its anchor`);
for (const f of summary.fallbackReports) console.log(`  fallback report (without the enclave) ${f.signature.slice(0, 20)}... run ${f.runId} at ${f.at ?? "?"}`);
for (const f of failures.slice(0, 20)) console.log(`  FAIL  ${f}`);
console.log(failures.length ? `audit: ${failures.length} problem(s)` : "audit: every report and listing verifies");
process.exit(failures.length ? 1 : 0);
