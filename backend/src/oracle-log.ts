import { type Address, getAddressDecoder, type Rpc, type Signature, type SolanaRpcApi } from "@solana/kit";
import { type CheckedTx, checkTransaction, signaturesOf } from "@tredio/sdk";

/**
 * The oracle's recent work as the chain shows it, for the admin console: the newest reports and
 * listings the registry received, each with its Ed25519 signatures checked over the exact bytes
 * against the registry's signer set (the SDK's audit helpers, as `pnpm audit:index` uses them).
 */

export interface LoggedReport {
  signature: string;
  blockTime: number | null;
  feePayer: string;
  /** A threshold of distinct members signed and the bytes name this registry. */
  ok: boolean;
  signers: string[];
  invalid: number;
  runId: string;
  observedAt: number;
  updates: Array<{ slot: number; number: number; index: number }>;
}

export interface LoggedListing {
  signature: string;
  blockTime: number | null;
  feePayer: string;
  ok: boolean;
  signers: string[];
  invalid: number;
  slot: number;
  number: number;
  identifier: string;
  index: number;
  surfacer: string;
}

export interface OracleLogView {
  registry: string;
  signers: string[];
  threshold: number;
  lastRunId: string;
  /** Registry transactions looked through for these. */
  scanned: number;
  reports: LoggedReport[];
  listings: LoggedListing[];
  at: number;
}

const LISTING_PREFIX = 17;

/** The fields of listing bytes (see `listingBytes` in the SDK), or null when they are not a listing. */
export function decodeListing(b: Uint8Array): { slot: number; number: number; observedAt: number; index: number; surfacer: string; identifier: string } | null {
  const fixed = LISTING_PREFIX + 32 + 1 + 4 + 8 + 8 + 1 + 1 + 32 + 32 + 32 + 16 + 1;
  if (b.length < fixed || new TextDecoder().decode(b.subarray(0, LISTING_PREFIX)) !== "tredio/listing/v1") return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = LISTING_PREFIX + 32;
  const slot = b[at]!;
  const number = dv.getUint32(at + 1, true);
  const observedAt = Number(dv.getBigInt64(at + 5, true));
  const index = Number(dv.getBigUint64(at + 13, true)) / 1e6;
  at += 1 + 4 + 8 + 8 + 1 + 1;
  const surfacer = getAddressDecoder().decode(b.subarray(at, at + 32));
  at += 32 + 32 + 32 + 16;
  const len = b[at]!;
  if (b.length !== at + 1 + len) return null;
  return { slot, number, observedAt, index, surfacer, identifier: new TextDecoder().decode(b.subarray(at + 1, at + 1 + len)) };
}

export class OracleLog {
  private cache: { at: number; view: OracleLogView } | null = null;
  private inflight: Promise<OracleLogView> | null = null;

  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly registry: Address,
    private readonly state: () => Promise<{ signers: string[]; threshold: number; lastRunId: bigint }>,
    private readonly ttlMs = 20_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** The newest `max` reports and listings among the registry's last `scan` transactions (cached briefly). */
  async view(max = 20, scan = 300): Promise<OracleLogView> {
    if (this.cache && this.now() - this.cache.at < this.ttlMs) return this.cache.view;
    this.inflight ??= this.read(max, scan).finally(() => {
      this.inflight = null;
    });
    const view = await this.inflight;
    this.cache = { at: this.now(), view };
    return view;
  }

  private async read(max: number, scan: number): Promise<OracleLogView> {
    const s = await this.state();
    const reports: LoggedReport[] = [];
    const listings: LoggedListing[] = [];
    const pending: Signature[] = [];
    let scanned = 0;
    // Trades read the registry too, so most of its transactions carry neither: check in small batches until enough are found.
    const flush = async () => {
      const batch = pending.splice(0, pending.length);
      const checked = await Promise.all(batch.map((sig) => checkTransaction(this.rpc, sig, this.registry, s.signers, s.threshold).catch(() => null)));
      for (const c of checked) if (c) this.add(c, reports, listings);
    };
    for await (const sig of signaturesOf(this.rpc, this.registry, scan, 100)) {
      scanned++;
      if (sig.err) continue;
      pending.push(sig.signature);
      if (pending.length >= 6) await flush();
      if (reports.length >= max && listings.length >= Math.min(max, 5)) break;
    }
    await flush();
    const byTime = (a: { blockTime: number | null }, b: { blockTime: number | null }) => (b.blockTime ?? 0) - (a.blockTime ?? 0);
    return { registry: this.registry, signers: s.signers, threshold: s.threshold, lastRunId: s.lastRunId.toString(), scanned, reports: reports.sort(byTime).slice(0, max), listings: listings.sort(byTime).slice(0, max), at: this.now() };
  }

  private add(c: CheckedTx, reports: LoggedReport[], listings: LoggedListing[]) {
    const base = { signature: c.signature, blockTime: c.blockTime, feePayer: c.feePayer, ok: c.ok, signers: c.payload.signers, invalid: c.payload.invalid };
    if (c.payload.kind === "report" && c.report) {
      reports.push({ ...base, runId: c.report.runId.toString(), observedAt: Number(c.report.observedAt), updates: c.report.updates.map((u) => ({ slot: u.slot, number: u.number, index: Number(u.index) / 1e6 })) });
    } else if (c.payload.kind === "listing") {
      const l = decodeListing(c.payload.bytes);
      if (l) listings.push({ ...base, slot: l.slot, number: l.number, identifier: l.identifier, index: l.index, surfacer: l.surfacer });
    }
  }
}
