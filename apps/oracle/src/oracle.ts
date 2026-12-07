// The coordinator: each run reads the registry, takes the collector's measurements, decides what
// to report and list, asks the signers to sign, and submits whatever reaches the threshold.
// It holds no key the registry trusts; it only pays the transaction fees.
//
// Which signers it asks: a primary set first, as many as the registry's threshold: the enclave always,
// and hosts from a window that slides by one host along SIGNER_URLS every SIGNER_ROTATION_SEC (five
// minutes), so every host signs reports through the day and each one is in the primary set three
// turns out of five. The turn comes from the run's observation time, so every batch and retry of a
// run asks the same set, and so does a restarted coordinator. Another signer is asked the moment a
// primary refuses, fails or has not answered within SIGNER_HEDGE_MS, so a proposal still lands as soon
// as a threshold signed; the host that left the window last is asked first, since it has counted the
// most recent readings. A primary still counting an item (the signer says so) is stood in for too:
// every host counts every reading anyway while the window turns, so standing in costs no extra count.
// SIGNER_PRIMARY_URLS (or SIGNER_ROTATION_SEC=0) fixes the primary set instead: then a primary still
// counting is not stood in for, and the item is offered again at the next run, by when it has counted
// it, so LunarCrush's shared calls are spent only by the primaries. Every signer still counts and
// checks everything it signs itself; none relies on another's count.
//
// The enclave: the program's enclave rule refuses a report the attested enclave key did not sign
// (unless the enclave has signed nothing for its fallback time) and every listing without it. So with
// an enclave (the deployment's `enclave.url`, or a signer whose /health shows an attestation) every
// proposal asks it at once and waits for its answer, up to its own timeout, even once the hosts have
// reached the threshold; its signature then goes on chain with three hosts'. A report it refused,
// failed or did not answer still goes out with host signatures (the program decides: a refused
// transaction fails in simulation and costs nothing); a listing waits for the next run. Without an
// enclave URL (a local stack) nothing waits for one.
//
// Scales: a trend listed from the method's wider-scale switch on is measured on the wider scale. Its
// listing time is the slot's `created_at` in the registry (a listing's own observation time), which
// every signer reads from the chain itself.
//
// Run ids: every set of bytes proposed gets its own run id (a retry with fewer items, or the next batch
// after one that did not land, takes the next id), because a signer refuses other bytes under a run
// id it already signed. Asking again for the same bytes is fine.
import { AccountRole, type Address, getAddressEncoder, type KeyPairSigner, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { COORDINATOR_HEADERS, coordinatorMessage, listingBytes, type Measurement, measure, type Method, pdas, type Readings, reportBytes, send, type SignerSignature, thresholdSignaturesInstruction, tredio } from "@tredio/sdk";
import { type Identifiers, type LiveTrend, type RegistryView, readRegistry } from "@tredio/sdk";
import { waitingPerpRequests } from "./perp-requests";
import { allocate, assetClassOf, baseOf, type Candidate, decide, freeListing } from "./plan";
import { type ListingProposal, listedAtOf, type Proposal, type ReportProposal, runIdClock } from "./proposal";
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
  /** Asked first, in order (SIGNER_PRIMARY_URLS), with no rotation; empty: the enclave, then hosts from the rotating window. */
  primaryUrls?: string[];
  /** The enclave's URL (the deployment's `enclave.url`), always in the default primary set. */
  enclaveUrls?: string[];
  /** How long each turn of the hosts' window lasts (SIGNER_ROTATION_SEC); 0 or unset: no rotation, hosts in signerUrls order. */
  rotationSec?: number;
  /** How long a signer may take before another is asked beside it (ms). */
  hedgeMs?: number;
  /** How long a signer may take at all (ms). */
  signerTimeoutMs?: number;
}

/** Signers' /health is read again after this long, to learn which key each URL signs with. */
export const SIGNER_INFO_TTL_MS = 10 * 60_000;

/** The rotation's turn at `atSec` (unix seconds): turns last `rotationSec`, so every batch and retry of one run, and a restarted coordinator, ask the same set. */
export const rotationTurn = (atSec: number, rotationSec: number): number => Math.floor(atSec / rotationSec);

/**
 * The signers a proposal goes to first (`primary`, as many as `threshold`) and those asked only in
 * their place (`standby`, in order). A signer whose key is known not to be in the registry's set goes
 * last: its signature would not count.
 *
 * With a `turn` (and no `configured` set): the enclave always, then hosts from a window that starts
 * at host `turn` (modulo the hosts in the set) and slides by one host each turn, so consecutive turns
 * differ by one host and each host is a primary in as many turns of a cycle as the window is wide
 * (three of five, with five hosts and the enclave under a threshold of four). Standbys are
 * the hosts out of the window, the one that left it last first: its counts are the freshest.
 * Without a turn: `configured` (SIGNER_PRIMARY_URLS) when given, else the enclave first; then `urls`
 * in their order, the same set every time.
 */
export function signerOrder(
  urls: readonly string[],
  o: { configured?: readonly string[]; enclave?: readonly string[]; addressOf: (url: string) => string | null; signers: readonly string[]; threshold: number; turn?: number },
): { primary: string[]; standby: string[] } {
  const eligible = (u: string) => {
    const a = o.addressOf(u);
    return a === null || o.signers.includes(a);
  };
  if (o.turn === undefined || o.configured?.length) {
    const head = o.configured?.length ? o.configured : (o.enclave ?? []);
    const preferred = [...new Set([...head.filter((u) => urls.includes(u)), ...urls])];
    const ordered = [...preferred.filter(eligible), ...preferred.filter((u) => !eligible(u))];
    const size = Math.max(o.threshold, o.configured?.filter((u) => urls.includes(u) && eligible(u)).length ?? 0);
    const primary = ordered.filter(eligible).slice(0, size);
    return { primary, standby: ordered.filter((u) => !primary.includes(u)) };
  }
  const enclaves = [...new Set((o.enclave ?? []).filter((u) => urls.includes(u)))].filter(eligible);
  const hosts = urls.filter((u) => !enclaves.includes(u) && eligible(u));
  const start = hosts.length === 0 ? 0 : ((o.turn % hosts.length) + hosts.length) % hosts.length;
  const turned = [...hosts.slice(start), ...hosts.slice(0, start)];
  const take = Math.max(0, o.threshold - enclaves.length);
  return { primary: [...enclaves, ...turned.slice(0, take)], standby: [...turned.slice(take).reverse(), ...urls.filter((u) => !eligible(u))] };
}

/**
 * A run's sampled trends and listings, each measured on the scale of its listing time: a live trend's is
 * its slot's `created_at`, read from the registry as every signer reads it; a listing's is its own
 * observation time, which the registry keeps as that. A trend whose slot does not hold it is left out.
 */
export function measureSample<T extends Pick<LiveTrend, "slot" | "number" | "id">, L extends { identifier: string }>(
  chain: Pick<RegistryView, "raw">,
  trends: readonly T[],
  listings: readonly L[],
  readingsOf: (id: string) => Readings,
  observedAt: number,
  method: Method,
): { trends: Array<{ trend: T; m: Measurement }>; listings: Array<L & { m: Measurement }> } {
  const m = (id: string, listedAt: number) => measure(readingsOf(id), assetClassOf(id) === "crypto", observedAt, listedAt, method);
  return {
    trends: trends.flatMap((trend) => {
      const listedAt = listedAtOf(chain, trend.slot, trend.number);
      return listedAt === null ? [] : [{ trend, m: m(trend.id, listedAt) }];
    }),
    listings: listings.map((l) => ({ ...l, m: m(l.identifier, observedAt) })),
  };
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
  /** Signatures gathered for the last proposal, which signers it went to first and which were asked, for /health. */
  lastProposal: { name: string; signatures: number; threshold: number; primary: string[]; asked: string[]; enclaveSigned: boolean | null; at: number } | null = null;
  /** The trends rotating out as the API last named them, kept for a run that cannot reach it. */
  lastRotating: string[] = [];
  /** The program's enclave rule as the last run read it: null while it is off. */
  enclaveRule: { attestedSignedAt: number; fallbackAfter: number } | null = null;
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

  /**
   * The API's candidate queue and the trends rotating out. When the API cannot answer, no candidates this
   * run, but the trends rotating out stay out: reporting one would reset its stale window and undo its
   * rotation (a run while the API restarted did, on 2026-12-07).
   */
  async candidateQueue(): Promise<{ candidates: Array<{ identifier: string; surfacer?: string; ticker?: string | null; reviewRequestHash?: string | null; reviewResponseHash?: string | null; pinned?: boolean; pick?: boolean }>; rotating: string[] }> {
    try {
      const q = await this.backend<{ candidates: Array<{ identifier: string; surfacer?: string; ticker?: string | null; reviewRequestHash?: string | null; reviewResponseHash?: string | null; pinned?: boolean; pick?: boolean }>; rotating: string[] }>("/v1/oracle/candidates");
      this.lastRotating = q.rotating;
      return q;
    } catch (e) {
      this.log({ err: (e as Error).message }, "candidate queue unavailable");
      return { candidates: [], rotating: this.lastRotating };
    }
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

  /** Whether the hosts asked first rotate (no SIGNER_PRIMARY_URLS, and a rotation period). */
  get rotating(): boolean {
    return !this.o.primaryUrls?.length && (this.o.rotationSec ?? 0) > 0;
  }

  /** The enclave's URLs: the deployment's `enclave.url` and any signer whose /health shows an attestation. */
  private enclaveUrls(): string[] {
    return [...new Set([...(this.o.enclaveUrls ?? []), ...this.o.signerUrls.filter((u) => this.signerInfo.get(u)?.enclave)])];
  }

  /**
   * The enclave whose signature a proposal waits for: one of SIGNER_URLS whose key is in the registry's
   * set (or not known yet). Null without one (a local stack): then no proposal waits for it.
   */
  enclaveFor(signers: readonly string[]): string | null {
    return (
      this.enclaveUrls().find((u) => {
        if (!this.o.signerUrls.includes(u)) return false;
        const a = this.signerInfo.get(u)?.address ?? null;
        return a === null || signers.includes(a);
      }) ?? null
    );
  }

  /** Which signers a proposal observed at `atSec` goes to first, and which stand in. */
  order(signers: readonly string[], threshold: number, atSec = Date.now() / 1000): { primary: string[]; standby: string[] } {
    const turn = this.rotating ? rotationTurn(atSec, this.o.rotationSec!) : undefined;
    return signerOrder(this.o.signerUrls, { configured: this.o.primaryUrls, enclave: this.enclaveUrls(), addressOf: (u) => this.signerInfo.get(u)?.address ?? null, signers, threshold, turn });
  }

  /** Asks the signers (primaries first); keeps answers whose signature verifies against a key of the registry's set. */
  async collect(proposal: Proposal, bytes: Uint8Array, signers: string[], threshold = signers.length, atSec = Date.now() / 1000): Promise<SignerSignature[]> {
    return (await this.ask(proposal, bytes, signers, threshold, atSec)).sigs;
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
   * The signatures (as soon as `threshold` distinct keys signed and the enclave has answered, or every
   * signer asked has answered), the enclave's first when it signed, and the item positions any refusal
   * named ("update 3: ..."), to drop and ask again. `enclaveSigned` is null without an enclave.
   */
  private async ask(
    proposal: Proposal,
    bytes: Uint8Array,
    signers: string[],
    threshold: number,
    atSec: number,
  ): Promise<{ sigs: SignerSignature[]; refusedItems: Set<number>; asked: string[]; primary: string[]; enclaveSigned: boolean | null; enclaveReason: string | null }> {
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
    const { primary, standby } = this.order(signers, threshold, atSec);
    // The program's enclave rule refuses a report the enclave did not sign while the enclave signs at
    // all, and every listing without it: the enclave is always asked at once, and a proposal waits for
    // its answer (up to its own timeout) even once the hosts have reached the threshold.
    const enclave = this.enclaveFor(signers);
    if (enclave !== null && !primary.includes(enclave)) {
      primary.push(enclave);
      if (standby.includes(enclave)) standby.splice(standby.indexOf(enclave), 1);
    }
    let enclaveSig: SignerSignature | null = null;
    let enclaveReason: string | null = null;
    let enclaveAnswered = enclave === null;
    // While the window turns every host counts every reading, so a host still counting is stood in
    // for like any other refusal; with a fixed set it is not, to keep the standbys' LunarCrush calls.
    const standInForCounting = this.rotating;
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
      const enough = out.length >= threshold && enclaveAnswered;
      if (over || (!enough && open > 0)) return;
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
          if (url === enclave) {
            enclaveAnswered = true;
            if (a.ok) enclaveSig = a.sig;
            else enclaveReason = a.reason;
          }
          if (a.ok) {
            const k = Buffer.from(a.sig.publicKey).toString("hex");
            if (!seen.has(k)) {
              seen.add(k);
              out.push(a.sig);
            }
          } else if (standInForCounting || !onlyCounting(a)) {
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
    // The enclave's signature first, so it is always among the threshold that goes on chain.
    const signed = enclaveSig === null ? out : [enclaveSig, ...out.filter((s) => s !== enclaveSig)];
    if (enclave !== null && enclaveSig === null && !enclaveAnswered) enclaveReason = "no answer";
    return { sigs: signed.slice(0, threshold), refusedItems: refusedItemsOf(refused.map((a) => a.reason)), asked, primary, enclaveSigned: enclave === null ? null : enclaveSig !== null, enclaveReason };
  }

  /** Submits once a threshold signed; otherwise null, with the items signers named in refusing. `atSec` is the proposal's observation time, which picks the rotation's turn. */
  protected async submit(name: string, proposal: Proposal, bytes: Uint8Array, signers: string[], threshold: number, build: () => Promise<Ix>, atSec: number): Promise<{ tx: string | null; refusedItems: Set<number> }> {
    const { sigs, refusedItems, asked, primary, enclaveSigned, enclaveReason } = await this.ask(proposal, bytes, signers, threshold, atSec);
    this.lastProposal = { name, signatures: sigs.length, threshold, primary, asked, enclaveSigned, at: Math.floor(Date.now() / 1000) };
    if (sigs.length < threshold) {
      this.log({ name, signatures: sigs.length, threshold, refusedItems: [...refusedItems], asked }, "below the threshold: not submitted");
      return { tx: null, refusedItems };
    }
    // The program's enclave rule needs the enclave's signature on every listing: without it a listing
    // waits for the next run, its slot still free.
    if (proposal.kind === "listing" && enclaveSigned === false) {
      this.log({ name, enclave: enclaveReason }, "listing without the enclave's signature: not submitted");
      return { tx: null, refusedItems };
    }
    // With the enclave rule on, an enclave that answered and refused some items (still counting a new reading,
    // or a count that failed) is up: those items are dropped and the rest asked again, so they go out with its
    // signature and the others follow once it has counted them. Host signatures alone go out only when the
    // enclave did not answer or refused outright; the program takes them only after five minutes of its
    // silence, which a quiet board reaches between reports, so a live enclave's refusal of one item must not
    // become a fallback report (one did on 2026-12-07 at 05:20 UTC, after a LunarCrush timeout).
    const enclaveItems = enclaveSigned === false && enclaveReason ? refusedItemsOf([enclaveReason]) : new Set<number>();
    if (proposal.kind === "report" && this.enclaveRule !== null && enclaveItems.size > 0) {
      this.log({ name, enclave: enclaveReason, dropping: [...enclaveItems] }, "the enclave refused items: asking again without them");
      return { tx: null, refusedItems: enclaveItems };
    }
    // A report the enclave refused outright, failed or did not answer in time still goes out with host
    // signatures only: the program accepts it once the enclave has signed nothing for its fallback
    // time, and otherwise refuses it in simulation, which costs nothing.
    if (enclaveSigned === false) this.log({ name, enclave: enclaveReason }, "submitting without the enclave's signature");
    // The sender puts two compute-budget instructions first, so the signatures are instruction 2
    // and the signed instruction is 3. The first threshold of signatures goes on chain: the enclave's
    // whenever it signed, then the first hosts to sign (normally the primaries', a standby's in place
    // of one that refused, failed or was slow).
    // A send that fails (a blockhash that expired, an RPC error) costs this submission, not the run.
    try {
      return { tx: await this.sendSigned(sigs, bytes, build), refusedItems: new Set() };
    } catch (e) {
      this.lastError = (e as Error).message.slice(0, 300);
      this.log({ name, err: this.lastError }, "submission failed");
      return { tx: null, refusedItems: new Set() };
    }
  }

  /** Sends the signed instruction behind the signatures' precompile instruction; the transaction's signature. */
  protected async sendSigned(sigs: SignerSignature[], bytes: Uint8Array, build: () => Promise<Ix>): Promise<string> {
    const sent = await send(this.rpc, this.submitter, [thresholdSignaturesInstruction(sigs, 3, bytes.length), await build()], { computeUnits: 250_000 });
    return sent.signature;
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
        const { tx, refusedItems } = await this.submit("report", proposal, bytes, chain.signers, chain.threshold, () => tredio.getSubmitReportInstructionAsync({ registry: this.registry, report: bytes }), observedAt);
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
      this.candidateQueue(),
    ]);
    this.threshold = chain.threshold;
    // The program's enclave rule (ext.rs): while it is on and the enclave signed recently, a report without its
    // signature is refused, so items the enclave refused are dropped and the rest asked again (see submit).
    this.enclaveRule = chain.ext?.attested ? { attestedSignedAt: chain.ext.attestedSignedAt, fallbackAfter: chain.ext.fallbackAfter } : null;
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
    const sampled = measureSample(chain, sample.trends, listings, readingsOf, observedAt, this.o.method);
    const decided = decide(
      sampled.trends,
      sampled.listings,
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
    return this.submit(
      "listing",
      proposal,
      bytes,
      signers,
      threshold,
      async () => {
        const ix = await tredio.getListTrendInstructionAsync({ registry: this.registry, payer: this.submitter, listing: bytes, number });
        if (previous === null) return ix;
        return { ...ix, accounts: [...ix.accounts, { address: await pdas.perpMarket(previous), role: AccountRole.READONLY }] };
      },
      observedAt,
    );
  }
}
