// The coordinator: each run reads the registry, takes the collector's measurements, decides what
// to report and list, asks every signer to sign, and submits whatever reaches the threshold.
// It holds no key the registry trusts; it only pays the transaction fees.
import { AccountRole, type Address, getAddressEncoder, type KeyPairSigner, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { COORDINATOR_HEADERS, coordinatorMessage, listingBytes, measure, type Method, pdas, type Readings, reportBytes, send, type SignerSignature, thresholdSignaturesInstruction, tredio } from "@tredio/sdk";
import { type Identifiers, type LiveTrend, readRegistry } from "@tredio/sdk";
import { waitingPerpRequests } from "./perp-requests";
import { allocate, assetClassOf, baseOf, type Candidate, decide, freeListing } from "./plan";
import type { ListingProposal, Proposal, ReportProposal } from "./proposal";
import { assetClassCode, type NewTrend, type Update } from "./types";

/** The registry's status code of a retired trend (registry.rs STATUS_RETIRED). */
const STATUS_RETIRED = 3;

/**
 * Updates per report: what fits a 1,232-byte transaction with a threshold of signatures. Measured:
 * 24 updates with 4 signatures make 1,190 bytes, each update adds 13 and each signature 110, so 4
 * signatures take 24 (two to spare), 5 take 16 and 6 take 8.
 */
export function updatesPerReport(threshold: number): number {
  return Math.max(1, Math.min(24, Math.floor((354 - 110 * (threshold - 4)) / 13) - 2));
}
export const UPDATES_PER_REPORT = updatesPerReport(4);

/** The item positions signers' refusals name ("update 3: ...; update 7: ...", "item 0 does not match ..."). */
export function refusedItemsOf(reasons: readonly string[]): Set<number> {
  const out = new Set<number>();
  for (const r of reasons) for (const m of r.matchAll(/(?:^|; )(?:update|item) (\d+)\b/g)) out.add(Number(m[1]));
  return out;
}
/** The program reads "no surfacer" as the all-zero address. */
export const NO_SURFACER = "11111111111111111111111111111111" as Address;

export interface OracleOptions {
  backendUrl: string;
  backendToken: string;
  maxSamplesPerRun: number;
  maxCandidatesPerRun: number;
  maxLiveTrends: number;
  heartbeatSec: number;
  deviationBps: number;
  minCreateIndexPoints: number;
  method: Method;
  signerUrls: string[];
  signerToken: string;
}

export interface RunResult {
  runId: string | null;
  sampled: number;
  created: string[];
  updated: number;
  txs: string[];
  skipped?: string;
}

export type SignerAnswer = { url: string; ok: true; sig: SignerSignature } | { url: string; ok: false; reason: string };

type Ix = Parameters<typeof send>[2][number];

export class Oracle {
  lastRun: (RunResult & { at: number }) | null = null;
  lastError: string | null = null;
  /** Counts submissions, to turn which signatures go on chain. */
  private turn = 0;
  /** Each signer's last answer, for /health. */
  signerState = new Map<string, { ok: boolean; reason: string | null; at: number }>();
  /** The chain's threshold and live trends at the last run, and when a report or listing last landed, for /health. */
  threshold: number | null = null;
  liveTrends = 0;
  lastLandedAt: number | null = null;

  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly submitter: KeyPairSigner,
    private readonly registry: Address,
    private readonly ids: Identifiers,
    private readonly o: OracleOptions,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly log: (fields: Record<string, unknown>, msg: string) => void = () => {},
  ) {}

  private async backend<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(`${this.o.backendUrl}${path}`, { headers: { authorization: `Bearer ${this.o.backendToken}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`backend ${path.split("?")[0]}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  /** Asks every signer; keeps answers whose signature verifies against a key of the registry's set. */
  async collect(proposal: Proposal, bytes: Uint8Array, signers: string[]): Promise<SignerSignature[]> {
    return (await this.ask(proposal, bytes, signers)).sigs;
  }

  /** The signatures, and the item positions any refusal named ("update 3: ..."), to drop and ask again. */
  private async ask(proposal: Proposal, bytes: Uint8Array, signers: string[]): Promise<{ sigs: SignerSignature[]; refusedItems: Set<number> }> {
    const trusted = new Set(signers);
    const enc = getAddressEncoder();
    // The shared token for the signers that hold it, and the submitter's signature over the exact body
    // for those that check the coordinator's key instead (the enclave signer holds no secret).
    const payload = JSON.stringify(proposal);
    const ts = Math.floor(Date.now() / 1000);
    const [coordinatorSig] = await this.submitter.signMessages([{ content: coordinatorMessage(ts, payload), signatures: {} } as never]);
    const sig = Buffer.from(Object.values(coordinatorSig as Record<string, Uint8Array>)[0]!).toString("base64");
    const headers = { "content-type": "application/json", authorization: `Bearer ${this.o.signerToken}`, [COORDINATOR_HEADERS.signature]: sig, [COORDINATOR_HEADERS.timestamp]: String(ts) };
    const answers: SignerAnswer[] = await Promise.all(
      this.o.signerUrls.map(async (url): Promise<SignerAnswer> => {
        try {
          const res = await this.fetchImpl(`${url}/v1/sign`, { method: "POST", headers, body: payload, signal: AbortSignal.timeout(10_000) });
          const body = (await res.json()) as { address?: string; signature?: string; reason?: string };
          if (!res.ok || !body.signature || !body.address) return { url, ok: false, reason: body.reason ?? `HTTP ${res.status}` };
          if (!trusted.has(body.address)) return { url, ok: false, reason: "key not in the registry's signer set" };
          const sig = { publicKey: Uint8Array.from(enc.encode(body.address as Address)), signature: Uint8Array.from(Buffer.from(body.signature, "base64")) };
          if (!ed25519.verify(sig.signature, bytes, sig.publicKey)) return { url, ok: false, reason: "signature does not verify" };
          return { url, ok: true, sig };
        } catch (e) {
          return { url, ok: false, reason: (e as Error).message.slice(0, 120) };
        }
      }),
    );
    const now = Math.floor(Date.now() / 1000);
    for (const a of answers) this.signerState.set(a.url, { ok: a.ok, reason: a.ok ? null : a.reason, at: now });
    const refused = answers.filter((a): a is Extract<SignerAnswer, { ok: false }> => !a.ok);
    if (refused.length) this.log({ refused: refused.map((a) => ({ url: a.url, reason: a.reason })) }, "signers refused");
    const seen = new Set<string>();
    const out: SignerSignature[] = [];
    for (const a of answers) {
      if (!a.ok) continue;
      const k = Buffer.from(a.sig.publicKey).toString("hex");
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(a.sig);
    }
    return { sigs: out, refusedItems: refusedItemsOf(refused.map((a) => a.reason)) };
  }

  /** Submits once a threshold signed; otherwise null, with the items signers named in refusing. */
  private async submit(name: string, proposal: Proposal, bytes: Uint8Array, signers: string[], threshold: number, build: () => Promise<Ix>): Promise<{ tx: string | null; refusedItems: Set<number> }> {
    const { sigs, refusedItems } = await this.ask(proposal, bytes, signers);
    if (sigs.length < threshold) {
      this.log({ name, signatures: sigs.length, threshold, refusedItems: [...refusedItems] }, "below the threshold: not submitted");
      return { tx: null, refusedItems };
    }
    // The sender puts two compute-budget instructions first, so the signatures are instruction 2
    // and the signed instruction is 3.
    // Every signer checks every proposal; which threshold of valid signatures goes on chain turns
    // with each submission, so the public audit sees every signer's key in use, not the first few.
    const start = this.turn++ % sigs.length;
    const picked = [...sigs.slice(start), ...sigs.slice(0, start)].slice(0, threshold);
    // A send that fails (a blockhash that expired, an RPC error) costs this submission, not the run.
    try {
      const sent = await send(this.rpc, this.submitter, [thresholdSignaturesInstruction(picked, 3, bytes.length), await build()], { computeUnits: 250_000 });
      return { tx: sent.signature, refusedItems: new Set() };
    } catch (e) {
      this.lastError = (e as Error).message.slice(0, 300);
      this.log({ name, err: this.lastError }, "submission failed");
      return { tx: null, refusedItems: new Set() };
    }
  }

  async run(nowSec = Math.floor(Date.now() / 1000)): Promise<RunResult> {
    const observedAt = nowSec;
    const [chain, queue] = await Promise.all([
      readRegistry(this.rpc, this.registry, this.ids, nowSec),
      this.backend<{ candidates: Array<{ identifier: string; surfacer?: string; ticker?: string | null; reviewRequestHash?: string | null; reviewResponseHash?: string | null; pinned?: boolean; pick?: boolean }>; rotating: string[] }>("/v1/oracle/candidates").catch((e: Error) => {
        this.log({ err: e.message }, "candidate queue unavailable");
        return { candidates: [], rotating: [] as string[] };
      }),
    ]);
    this.threshold = chain.threshold;
    this.liveTrends = chain.trends.filter((t) => t.status !== "retired").length;
    const rotating = new Set(queue.rotating);
    // Perp requests fill only at the next report and expire before a steady trend's heartbeat: a
    // trend with one waiting is due now, as one with a series waiting on its settlement is.
    const waiting = await waitingPerpRequests(this.rpc, nowSec).catch((e: Error) => {
      this.log({ err: e.message }, "perp requests unavailable");
      return new Map<number, number>();
    });
    const live: LiveTrend[] = chain.trends
      .filter((t) => t.status !== "retired" && !rotating.has(t.id))
      .map((t) => (waiting.get(t.number) ? { ...t, pendingDue: t.pendingDue + waiting.get(t.number)! } : t));
    const statusOf = (id: string) => chain.trends.find((t) => t.id === id)?.status ?? null;
    const liveBases = new Set(chain.trends.filter((t) => t.status !== "retired").map((t) => baseOf(t.id)));
    const candidates: Candidate[] = queue.candidates
      .filter((c) => !liveBases.has(baseOf(c.identifier)))
      .map((c) => ({
        identifier: baseOf(c.identifier),
        surfacer: c.surfacer ?? null,
        ticker: c.ticker ?? null,
        reviewRequestHash: c.reviewRequestHash ?? null,
        reviewResponseHash: c.reviewResponseHash ?? null,
        pinned: c.pinned === true,
        pick: c.pick === true,
      }));
    const ordered = [...candidates.filter((c) => c.pinned), ...candidates.filter((c) => !c.pinned && c.pick), ...candidates.filter((c) => !c.pinned && !c.pick)];
    const free = Math.min(chain.freeSlots.length, Math.max(0, this.o.maxLiveTrends - live.length));
    const sample = allocate(live, ordered, this.o.maxSamplesPerRun, this.o.maxCandidatesPerRun, free);
    const listings = sample.candidates.flatMap((c) => {
      const id = freeListing(c.identifier, statusOf);
      return id ? [{ candidate: c, identifier: id }] : [];
    });
    const bases = [...new Set([...sample.trends.map((t) => baseOf(t.id)), ...listings.map((l) => l.candidate.identifier)])];
    const measured =
      bases.length === 0
        ? { trends: {} as Record<string, { readings: Readings }> }
        : await this.backend<{ trends: Record<string, { readings: Readings }> }>(`/v1/oracle/measurements?ids=${encodeURIComponent(bases.join(","))}`).catch((e: Error) => {
            this.log({ err: e.message }, "measurements unavailable");
            return { trends: {} as Record<string, { readings: Readings }> };
          });
    const readingsOf = (id: string) => measured.trends[baseOf(id)]?.readings ?? {};
    const m = (id: string) => measure(readingsOf(id), assetClassOf(id) === "crypto", observedAt, this.o.method);
    const decided = decide(
      sample.trends.map((trend) => ({ trend, m: m(trend.id) })),
      listings.map((l) => ({ ...l, m: m(l.identifier) })),
      { now: observedAt, heartbeatSec: this.o.heartbeatSec, deviationBps: this.o.deviationBps, minCreateIndexPoints: this.o.minCreateIndexPoints, minConfirmNetflowUsd: this.o.method.nansen.minConfirmNetflowUsd },
    );

    const result: RunResult = { runId: null, sampled: sample.trends.length + listings.length, created: [], updated: 0, txs: [] };
    let runId = chain.lastRunId + 1n > BigInt(observedAt) ? chain.lastRunId + 1n : BigInt(observedAt);
    const perReport = updatesPerReport(chain.threshold);
    for (let i = 0; i < decided.updates.length; i += perReport) {
      let batch: Update[] = decided.updates.slice(i, i + perReport);
      // A signer refuses a whole batch for one item it computes differently; drop the items a
      // refusal names and ask once more, so one trend never holds back the rest.
      for (let attempt = 0; attempt < 2 && batch.length > 0; attempt++) {
        const bytes = reportBytes(this.registry, runId, BigInt(observedAt), batch.map((u) => ({ slot: u.slot, number: u.number, index: BigInt(u.index) })));
        const proposal: ReportProposal = { kind: "report", bytes: Buffer.from(bytes).toString("base64"), items: batch.map((u) => ({ slot: u.slot, number: u.number, id: u.id, readings: readingsOf(u.id) })) };
        const { tx, refusedItems } = await this.submit("report", proposal, bytes, chain.signers, chain.threshold, () => tredio.getSubmitReportInstructionAsync({ registry: this.registry, report: bytes }));
        if (tx) {
          result.txs.push(tx);
          result.updated += batch.length;
          result.runId = runId.toString();
          runId += 1n;
          break;
        }
        if (refusedItems.size === 0) break;
        this.log({ dropped: batch.filter((_, k) => refusedItems.has(k)).map((u) => u.id) }, "dropping refused items and asking again");
        batch = batch.filter((_, k) => !refusedItems.has(k));
      }
    }
    let number = chain.nextNumber;
    const slots = [...chain.freeSlots];
    for (const n of decided.new_trends) {
      const slot = slots.shift();
      if (slot === undefined) break;
      const pinned = candidates.find((c) => c.identifier === baseOf(n.identifier))?.pinned === true;
      // A slot a retired trend held: the listing names that trend's perp market, which the program
      // checks holds no open position before the slot is listed again.
      const held = chain.raw.slots[slot];
      const previous = held && held.status === STATUS_RETIRED ? held.number : null;
      const { tx } = await this.list(n, slot, number, observedAt, chain.signers, chain.threshold, readingsOf(n.identifier), pinned, previous);
      if (tx) {
        result.txs.push(tx);
        result.created.push(n.identifier);
        number += 1;
      } else {
        slots.unshift(slot);
      }
    }
    if (result.txs.length === 0) result.skipped = decided.updates.length + decided.new_trends.length === 0 ? "nothing to report" : "signers below the threshold";
    this.lastRun = { ...result, at: nowSec };
    if (result.txs.length) {
      this.lastLandedAt = nowSec;
      this.lastError = null;
      this.log({ runId: result.runId, created: result.created, updated: result.updated, txs: result.txs }, "report submitted");
    }
    return result;
  }

  private async list(n: NewTrend, slot: number, number: number, observedAt: number, signers: string[], threshold: number, readings: Readings, pinned: boolean, previous: number | null = null): Promise<{ tx: string | null }> {
    const hex = (h: string | null) => (h ? Uint8Array.from(Buffer.from(h, "hex")) : new Uint8Array(32));
    const bytes = listingBytes(this.registry, {
      slot,
      number,
      observedAt: BigInt(observedAt),
      index: BigInt(n.index),
      assetClass: assetClassCode(n.asset_class),
      smartMoneyConfirmed: n.smart_money_confirmed,
      surfacer: (n.surfacer ?? NO_SURFACER) as Address,
      reviewRequestHash: hex(n.review_request_hash),
      reviewResponseHash: hex(n.review_response_hash),
      asset: n.asset ?? "",
      identifier: n.identifier,
    });
    const proposal: ListingProposal = { kind: "listing", bytes: Buffer.from(bytes).toString("base64"), readings, pinned };
    return this.submit("listing", proposal, bytes, signers, threshold, async () => {
      const ix = await tredio.getListTrendInstructionAsync({ registry: this.registry, payer: this.submitter, listing: bytes, number });
      if (previous === null) return ix;
      return { ...ix, accounts: [...ix.accounts, { address: await pdas.perpMarket(previous), role: AccountRole.READONLY }] };
    });
  }
}
