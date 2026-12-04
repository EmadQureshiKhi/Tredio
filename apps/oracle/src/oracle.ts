// The coordinator: each run reads the registry, takes the collector's measurements, decides what
// to report and list, asks the signers to sign, and submits whatever reaches the threshold.
// It holds no key the registry trusts; it only pays the transaction fees.
//
// Which signers it asks: a primary set first, as many as the registry's threshold (the enclave and
// then the hosts in SIGNER_URLS order, or SIGNER_PRIMARY_URLS), the same every time, so each reading
// is counted again by the same signers and LunarCrush's shared calls are spent once per primary, not
// once per signer. Another signer is asked the moment a primary refuses, fails or has not answered
// within SIGNER_HEDGE_MS, so a proposal still lands as soon as a threshold signed. A primary that
// refuses an item only while its own counts are still under way (the signer says so) is not stood in
// for: the item is dropped and offered again next run, by when that primary has counted it. Every
// signer still counts and checks everything it signs itself; none relies on another's count.
//
// Run ids: every set of bytes proposed gets its own run id (a retry with fewer items, or the next batch
// after one that did not land, takes the next id), because a signer refuses other bytes under a run
// id it already signed. Asking again for the same bytes is fine.
import { AccountRole, type Address, getAddressEncoder, type KeyPairSigner, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { COORDINATOR_HEADERS, coordinatorMessage, listingBytes, measure, type Method, pdas, type Readings, reportBytes, send, type SignerSignature, thresholdSignaturesInstruction, tredio } from "@tredio/sdk";
import { type Identifiers, type LiveTrend, readRegistry } from "@tredio/sdk";
import { waitingPerpRequests } from "./perp-requests";
import { allocate, assetClassOf, baseOf, type Candidate, decide, freeListing } from "./plan";
import { type ListingProposal, type Proposal, type ReportProposal, runIdClock } from "./proposal";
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
  /** Asked first, in order (SIGNER_PRIMARY_URLS); empty: the enclave, then signerUrls in order. */
  primaryUrls?: string[];
  /** The enclave's URL (the deployment's `enclave.url`), put first in the default primary set. */
  enclaveUrls?: string[];
  /** How long a signer may take before another is asked beside it (ms). */
  hedgeMs?: number;
  /** How long a signer may take at all (ms). */
  signerTimeoutMs?: number;
}

/** Signers' /health is read again after this long, to learn which key each URL signs with. */
export const SIGNER_INFO_TTL_MS = 10 * 60_000;

/**
 * The signers a proposal goes to first (`primary`, as many as `threshold`) and those asked only in
 * their place (`standby`, in order). Preferred order: `configured` (SIGNER_PRIMARY_URLS) when given,
 * else the enclave first; then `urls` in their order. A signer whose key is known not to be in the
 * registry's set goes last: its signature would not count.
 */
export function signerOrder(urls: readonly string[], o: { configured?: readonly string[]; enclave?: readonly string[]; addressOf: (url: string) => string | null; signers: readonly string[]; threshold: number }): { primary: string[]; standby: string[] } {
  const head = o.configured?.length ? o.configured : (o.enclave ?? []);
  const preferred = [...new Set([...head.filter((u) => urls.includes(u)), ...urls])];
  const eligible = (u: string) => {
    const a = o.addressOf(u);
    return a === null || o.signers.includes(a);
  };
  const ordered = [...preferred.filter(eligible), ...preferred.filter((u) => !eligible(u))];
  const size = Math.max(o.threshold, o.configured?.filter((u) => urls.includes(u) && eligible(u)).length ?? 0);
  const primary = ordered.filter(eligible).slice(0, size);
  return { primary, standby: ordered.filter((u) => !primary.includes(u)) };
}

export interface RunResult {
  runId: string | null;
  sampled: number;
  created: string[];
  updated: number;
  txs: string[];
  skipped?: string;
}

export type SignerAnswer =
  | { url: string; ok: true; sig: SignerSignature }
  | { url: string; ok: false; reason: string; /** Items the signer refused only while its own counts finish. */ counting?: number[] };

/** A refusal that names only items still being counted by that signer: another signer is not asked in its place. */
export function onlyCounting(a: SignerAnswer): boolean {
  if (a.ok || !a.counting?.length) return false;
  const named = refusedItemsOf([a.reason]);
  // A listing's refusal names no item: the signer's `counting: [0]` covers it.
  if (named.size === 0) return a.counting.length === 1 && a.counting[0] === 0 && !/update \d+/.test(a.reason);
  return [...named].every((i) => a.counting!.includes(i));
}

type Ix = Parameters<typeof send>[2][number];

export class Oracle {
  lastRun: (RunResult & { at: number }) | null = null;
  lastError: string | null = null;
  /** Each signer's last answer and its place (primary or standby), for /health. */
  signerState = new Map<string, { ok: boolean; reason: string | null; at: number; role: "primary" | "standby" }>();
  /** What each signer's /health says: its key and whether it runs in the enclave. */
  signerInfo = new Map<string, { address: string | null; enclave: boolean }>();
  private signerInfoAt = 0;
  /** Signatures gathered for the last proposal, and which signers were asked, for /health. */
  lastProposal: { name: string; signatures: number; threshold: number; asked: string[]; at: number } | null = null;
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

  /** Reads each signer's /health (its key, and whether it is the enclave) when the last read is older than SIGNER_INFO_TTL_MS. */
  async refreshSigners(force = false): Promise<void> {
    if (!force && Date.now() - this.signerInfoAt < SIGNER_INFO_TTL_MS) return;
    this.signerInfoAt = Date.now();
    await Promise.all(
      this.o.signerUrls.map(async (url) => {
        try {
          const res = await this.fetchImpl(`${url}/health`, { signal: AbortSignal.timeout(3_000) });
          const h = (await res.json()) as { address?: unknown; attestation?: unknown };
          if (typeof h.address === "string") this.signerInfo.set(url, { address: h.address, enclave: h.attestation === "confidential-space" });
        } catch {
          // Unknown for now: it stays eligible, and its next answer names its key.
        }
      }),
    );
  }

  /** Which signers this proposal goes to first, and which stand in. */
  order(signers: readonly string[], threshold: number): { primary: string[]; standby: string[] } {
    const enclave = [...new Set([...(this.o.enclaveUrls ?? []), ...this.o.signerUrls.filter((u) => this.signerInfo.get(u)?.enclave)])];
    return signerOrder(this.o.signerUrls, { configured: this.o.primaryUrls, enclave, addressOf: (u) => this.signerInfo.get(u)?.address ?? null, signers, threshold });
  }

  /** Asks the signers (primaries first); keeps answers whose signature verifies against a key of the registry's set. */
  async collect(proposal: Proposal, bytes: Uint8Array, signers: string[], threshold = signers.length): Promise<SignerSignature[]> {
    return (await this.ask(proposal, bytes, signers, threshold)).sigs;
  }

  private async askOne(url: string, headers: Record<string, string>, payload: string, bytes: Uint8Array, trusted: ReadonlySet<string>, stop: AbortSignal): Promise<SignerAnswer> {
    const enc = getAddressEncoder();
    try {
      const signal = AbortSignal.any([stop, AbortSignal.timeout(this.o.signerTimeoutMs ?? 10_000)]);
      const res = await this.fetchImpl(`${url}/v1/sign`, { method: "POST", headers, body: payload, signal });
      const body = (await res.json()) as { address?: string; signature?: string; reason?: string; counting?: unknown };
      if (typeof body.address === "string") this.signerInfo.set(url, { address: body.address, enclave: this.signerInfo.get(url)?.enclave ?? false });
      if (!res.ok || !body.signature || !body.address) {
        const counting = Array.isArray(body.counting) ? body.counting.filter((i): i is number => Number.isInteger(i)) : [];
        return { url, ok: false, reason: body.reason ?? `HTTP ${res.status}`, counting };
      }
      if (!trusted.has(body.address)) return { url, ok: false, reason: "key not in the registry's signer set" };
      const sig = { publicKey: Uint8Array.from(enc.encode(body.address as Address)), signature: Uint8Array.from(Buffer.from(body.signature, "base64")) };
      if (!ed25519.verify(sig.signature, bytes, sig.publicKey)) return { url, ok: false, reason: "signature does not verify" };
      return { url, ok: true, sig };
    } catch (e) {
      return { url, ok: false, reason: (e as Error).message.slice(0, 120) };
    }
  }

  /**
   * The signatures (as soon as `threshold` distinct keys signed, or every signer asked has answered),
   * and the item positions any refusal named ("update 3: ..."), to drop and ask again.
   */
  private async ask(proposal: Proposal, bytes: Uint8Array, signers: string[], threshold: number): Promise<{ sigs: SignerSignature[]; refusedItems: Set<number>; asked: string[] }> {
    const trusted = new Set(signers);
    // The shared token for the signers that hold it, and the submitter's signature over the exact body
    // for those that check the coordinator's key instead (the enclave signer holds no secret). Signed
    // for each request, so a standby asked seconds later gets a fresh timestamp.
    const payload = JSON.stringify(proposal);
    const headersNow = async (): Promise<Record<string, string>> => {
      const ts = Math.floor(Date.now() / 1000);
      const [coordinatorSig] = await this.submitter.signMessages([{ content: coordinatorMessage(ts, payload), signatures: {} } as never]);
      const sig = Buffer.from(Object.values(coordinatorSig as Record<string, Uint8Array>)[0]!).toString("base64");
      return { "content-type": "application/json", authorization: `Bearer ${this.o.signerToken}`, [COORDINATOR_HEADERS.signature]: sig, [COORDINATOR_HEADERS.timestamp]: String(ts) };
    };
    const { primary, standby } = this.order(signers, threshold);
    const waiting = [...standby];
    const stop = new AbortController();
    const answers: SignerAnswer[] = [];
    const out: SignerSignature[] = [];
    const seen = new Set<string>();
    const asked: string[] = [];
    let open = 0;
    let over = false;
    let finish = () => {};
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const end = () => {
      if (over || (out.length < threshold && open > 0)) return;
      over = true;
      stop.abort();
      finish();
    };
    const start = (url: string, role: "primary" | "standby") => {
      open++;
      asked.push(url);
      let stoodIn = false;
      const standIn = () => {
        if (stoodIn || over) return;
        stoodIn = true;
        const next = waiting.shift();
        if (next) start(next, "standby");
      };
      // Not back in time: another signer is asked beside it (whichever signs first counts).
      const hedge = setTimeout(standIn, this.o.hedgeMs ?? 8_000);
      void headersNow()
        .then((headers) => this.askOne(url, headers, payload, bytes, trusted, stop.signal))
        .catch((e: Error): SignerAnswer => ({ url, ok: false, reason: e.message.slice(0, 120) }))
        .then((a) => {
          clearTimeout(hedge);
          open--;
          if (over) return;
          answers.push(a);
          this.signerState.set(url, { ok: a.ok, reason: a.ok ? null : a.reason, at: Math.floor(Date.now() / 1000), role });
          if (a.ok) {
            const k = Buffer.from(a.sig.publicKey).toString("hex");
            if (!seen.has(k)) {
              seen.add(k);
              out.push(a.sig);
            }
          } else if (!onlyCounting(a)) {
            standIn();
          }
          end();
        });
    };
    for (const url of primary) start(url, "primary");
    end();
    await done;
    const refused = answers.filter((a): a is Extract<SignerAnswer, { ok: false }> => !a.ok);
    if (refused.length) this.log({ refused: refused.map((a) => ({ url: a.url, reason: a.reason, counting: a.counting })), asked }, "signers refused");
    return { sigs: out.slice(0, threshold), refusedItems: refusedItemsOf(refused.map((a) => a.reason)), asked };
  }

  /** Submits once a threshold signed; otherwise null, with the items signers named in refusing. */
  protected async submit(name: string, proposal: Proposal, bytes: Uint8Array, signers: string[], threshold: number, build: () => Promise<Ix>): Promise<{ tx: string | null; refusedItems: Set<number> }> {
    const { sigs, refusedItems, asked } = await this.ask(proposal, bytes, signers, threshold);
    this.lastProposal = { name, signatures: sigs.length, threshold, asked, at: Math.floor(Date.now() / 1000) };
    if (sigs.length < threshold) {
      this.log({ name, signatures: sigs.length, threshold, refusedItems: [...refusedItems], asked }, "below the threshold: not submitted");
      return { tx: null, refusedItems };
    }
    // The sender puts two compute-budget instructions first, so the signatures are instruction 2
    // and the signed instruction is 3. The first threshold of signatures goes on chain: normally the
    // primaries' (with exactly a threshold gathered there is nothing to turn between), with a
    // standby's in place of a primary that refused, failed or was slow.
    // A send that fails (a blockhash that expired, an RPC error) costs this submission, not the run.
    try {
      const sent = await send(this.rpc, this.submitter, [thresholdSignaturesInstruction(sigs, 3, bytes.length), await build()], { computeUnits: 250_000 });
      return { tx: sent.signature, refusedItems: new Set() };
    } catch (e) {
      this.lastError = (e as Error).message.slice(0, 300);
      this.log({ name, err: this.lastError }, "submission failed");
      return { tx: null, refusedItems: new Set() };
    }
  }

  /**
   * Reports `updates` in batches from run id `firstRunId`: every set of bytes asked for takes the next
   * run id, whether or not it lands. A batch some signers refused is asked once more without the
   * items they named. Returns the transactions, how many updates landed, the last run id that landed,
   * and the next free run id.
   */
  protected async reportUpdates(
    updates: readonly Update[],
    firstRunId: bigint,
    observedAt: number,
    chain: { signers: string[]; threshold: number },
    readingsOf: (id: string) => Readings,
  ): Promise<{ txs: string[]; updated: number; landedRunId: bigint | null; nextRunId: bigint }> {
    let runId = firstRunId;
    const out = { txs: [] as string[], updated: 0, landedRunId: null as bigint | null };
    const perReport = updatesPerReport(chain.threshold);
    for (let i = 0; i < updates.length; i += perReport) {
      let batch: Update[] = updates.slice(i, i + perReport);
      // A signer refuses a whole batch for one item it computes differently; drop the items a
      // refusal names and ask once more, so one trend never holds back the rest.
      for (let attempt = 0; attempt < 2 && batch.length > 0; attempt++) {
        const id = runId++;
        const bytes = reportBytes(this.registry, id, BigInt(observedAt), batch.map((u) => ({ slot: u.slot, number: u.number, index: BigInt(u.index) })));
        const proposal: ReportProposal = { kind: "report", bytes: Buffer.from(bytes).toString("base64"), items: batch.map((u) => ({ slot: u.slot, number: u.number, id: u.id, readings: readingsOf(u.id) })) };
        const { tx, refusedItems } = await this.submit("report", proposal, bytes, chain.signers, chain.threshold, () => tredio.getSubmitReportInstructionAsync({ registry: this.registry, report: bytes }));
        if (tx) {
          out.txs.push(tx);
          out.updated += batch.length;
          out.landedRunId = id;
          break;
        }
        if (refusedItems.size === 0) break;
        this.log({ dropped: batch.filter((_, k) => refusedItems.has(k)).map((u) => u.id) }, "dropping refused items and asking again");
        batch = batch.filter((_, k) => !refusedItems.has(k));
      }
    }
    return { ...out, nextRunId: runId };
  }

  async run(nowSec = Math.floor(Date.now() / 1000)): Promise<RunResult> {
    const observedAt = nowSec;
    await this.refreshSigners();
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
    // Above the chain's last run id and every id this coordinator asked for in earlier runs: ids track the
    // clock in milliseconds (a run asks for a few at most), so a signer that lost its record of signed ids,
    // which refuses ids up to its loss time plus the lead, signs again once the clock passes that.
    const clockId = runIdClock(observedAt);
    const firstRunId = chain.lastRunId + 1n > clockId ? chain.lastRunId + 1n : clockId;
    const reported = await this.reportUpdates(decided.updates, firstRunId, observedAt, chain, readingsOf);
    result.txs.push(...reported.txs);
    result.updated = reported.updated;
    if (reported.landedRunId !== null) result.runId = reported.landedRunId.toString();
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
