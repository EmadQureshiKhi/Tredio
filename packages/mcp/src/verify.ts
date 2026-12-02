/**
 * Checking the attention index without trusting Tredio's API: find the newest `submit_report`
 * transaction on the registry that carries the trend, verify every Ed25519 signature in it locally
 * over the exact report bytes the registry instruction carried (the SDK's audit check), check that
 * the signers are distinct members of the registry's signer set reaching its threshold, and that
 * the trend's index on chain came from (or after) that report.
 * Also the AI review check: the on-chain review hashes against SHA-256 of the bodies the API serves.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { checkTransaction, type CheckedTx, type DecodedReport, signaturesOf } from "@tredio/sdk";
import { type Chain, checkpoints, type LiveTrend } from "./chain";
import { points } from "./units";

/** How the trend's on-chain index relates to a verified report. */
export function trendAgainstReport(t: LiveTrend, report: DecodedReport) {
  const entry = report.updates.find((u) => u.slot === t.slot && u.number === t.number) ?? null;
  const history = checkpoints(t.slotData);
  const cp = history.find((c) => c.run === report.runId) ?? null;
  const latest = history.at(-1) ?? null;
  let verdict: "matches" | "precedes" | "not_applied" | "not_in_report";
  let explanation: string;
  if (!entry) {
    verdict = "not_in_report";
    explanation = "this report does not carry the trend";
  } else if (!cp) {
    verdict = "not_applied";
    explanation = "the registry holds no checkpoint from this report for the trend (the update was refused, or the history has rolled past it)";
  } else if (latest && latest.run === report.runId) {
    const rawMatches = t.slotData.raw === entry.index;
    const indexMatches = t.slotData.index === cp.index;
    verdict = rawMatches && indexMatches ? "matches" : "not_applied";
    explanation = rawMatches && indexMatches
      ? cp.index === entry.index
        ? "the on-chain index is exactly the signed value"
        : "the on-chain index is the signed value after the registry's per-report move clamp"
      : "the newest checkpoint names this report but the slot holds other values";
  } else {
    verdict = "precedes";
    explanation = "the signed value was applied, and newer reports have moved the index since";
  }
  return {
    verdict,
    explanation,
    signedIndex: entry ? points(entry.index) : null,
    appliedIndex: cp ? points(cp.index) : null,
    clamped: entry && cp ? cp.index !== entry.index : null,
    currentIndex: points(t.slotData.index),
    currentRaw: points(t.slotData.raw),
  };
}

/** Finds the newest report on the registry that carries `trend` and checks it. */
export async function verifyIndex(chain: Chain, t: LiveTrend, o: { maxTransactions?: number } = {}) {
  const reg = await chain.registry();
  const signerSet = reg.signers.slice(0, reg.signerCount) as string[];
  const carries = (c: CheckedTx) => c.report?.updates.some((u) => u.slot === t.slot && u.number === t.number) ?? false;
  let newest: CheckedTx | null = null;
  let found: CheckedTx | null = null;
  let looked = 0;
  // Every trade reads the registry too, so reports sit among many other transactions.
  for await (const s of signaturesOf(chain.rpc, chain.registryAddress, o.maxTransactions ?? 400, 200)) {
    looked++;
    if (s.err) continue;
    const c = await checkTransaction(chain.rpc, s.signature, chain.registryAddress, signerSet, reg.threshold);
    if (!c || c.payload.kind !== "report") continue;
    newest ??= c;
    if (carries(c)) {
      found = c;
      break;
    }
  }
  const signerSetJson = { signers: signerSet, threshold: reg.threshold, lastRunId: reg.lastRunId.toString() };
  if (!found) {
    return {
      trend: t.identifier,
      verdict: "unverified",
      reason: newest ? `the newest report (${newest.signature}) does not carry ${t.identifier}, and none of the last ${looked} registry transactions does` : `no submit_report among the registry's last ${looked} transactions`,
      newestReport: newest ? reportJson(newest, signerSet) : null,
      signerSet: signerSetJson,
    };
  }
  // The slot read before the scan may predate the report just found: compare with the registry now.
  const nowReg = await chain.registry(true);
  const slotNow = nowReg.slots[t.slot]!;
  const index = trendAgainstReport({ ...t, slotData: slotNow.number === t.number ? slotNow : t.slotData }, found.report!);
  const members = found.payload.signers.filter((x) => signerSet.includes(x));
  const ok = found.ok && found.payload.invalid === 0 && (index.verdict === "matches" || index.verdict === "precedes");
  return {
    trend: t.identifier,
    verdict: ok ? "valid" : "invalid",
    summary: ok
      ? `${members.length} of the registry's ${signerSet.length} signers (threshold ${reg.threshold}) signed exactly the report in ${found.signature}; ${index.explanation}`
      : `the report in ${found.signature} does not check out: ${found.payload.invalid ? `${found.payload.invalid} signature(s) fail or cover other bytes; ` : ""}${members.length < reg.threshold ? `only ${members.length} valid member signature(s) of threshold ${reg.threshold}; ` : ""}${index.explanation}`,
    report: reportJson(found, signerSet),
    index,
    signerSet: signerSetJson,
    newerReportWithoutTrend: newest && newest.signature !== found.signature ? newest.signature : null,
    note: "signatures are verified here with Ed25519 over the exact bytes the registry instruction carried; signers are checked against the registry's current signer set",
  };
}

function reportJson(c: CheckedTx, signerSet: string[]) {
  return {
    signature: c.signature,
    blockTime: c.blockTime,
    relayedBy: c.feePayer,
    runId: c.report?.runId.toString() ?? null,
    observedAt: c.report ? Number(c.report.observedAt) : null,
    updates: c.report?.updates.length ?? null,
    validSigners: c.payload.signers,
    validMemberSigners: c.payload.signers.filter((x) => signerSet.includes(x)),
    invalidSignatures: c.payload.invalid,
    thresholdMetAndNamesRegistry: c.ok,
  };
}

const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** SHA-256 (hex) of the exact UTF-8 bytes of a review body. */
export const reviewHash = (body: string) => hexOf(sha256(new TextEncoder().encode(body)));

/** Compares the on-chain review hashes with the bodies the API served (null when it served none). */
export function checkReviewBodies(onChain: { requestHash: string | null; responseHash: string | null }, bodies: { request: string; response: string } | null) {
  if (!bodies) return { bodiesAvailable: false, requestMatches: null, responseMatches: null, ok: null };
  const requestHash = reviewHash(bodies.request);
  const responseHash = reviewHash(bodies.response);
  const requestMatches = onChain.requestHash === requestHash;
  const responseMatches = onChain.responseHash === responseHash;
  return { bodiesAvailable: true, requestHash, responseHash, requestMatches, responseMatches, ok: requestMatches && responseMatches };
}

