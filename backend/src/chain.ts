import { type Address, createSolanaRpcFromTransport, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { type Cluster, pdas, type PoolTransport, poolTransport, STATUS, tredio } from "@tredio/sdk";
import type { AccountView } from "./api/solana-auth";
import type { Deployment } from "./deployment";

/**
 * Read-only Solana access: the registry's trends (its slots, with each trend's listing from its
 * Trend account), trading accounts and balances, read through the SDK's RPC pool at `confirmed`
 * (a just-opened account or a just-granted session is visible at once). Trends are cached briefly,
 * since the radar, collector and API all ask for them: a snapshot past its freshness window is
 * still served while a refresh runs behind it, so a rate-limited RPC never holds up a request.
 */

export const STATUS_NAMES = ["None", "Active", "Cooling", "Retired"] as const;
export type TrendStatus = (typeof STATUS_NAMES)[number];
export const ASSET_CLASS_NAMES = ["crypto", "equity", "commodity", "fx", "person", "politics", "topic"] as const;
/** The program reads "no surfacer" as the all-zero address. */
export const NO_SURFACER = "11111111111111111111111111111111";
const INDEX_SCALE = 1_000_000;
const COMMITMENT = { commitment: "confirmed" as const };

export interface ChainTrend {
  /** The trend's identifier (`topic:openai`), which is also its id in the API. */
  id: string;
  identifier: string;
  /** The program's trend number (1, 2, ...). */
  number: number;
  /** The registry slot it holds, or null once a later listing took the slot over. */
  slot: number | null;
  assetClass: number;
  status: TrendStatus;
  createdAt: number;
  updatedAt: number;
  /** When the trend entered its current status (for a retired trend, when it retired). */
  statusSince: number;
  /** Index points (registry units / 1e6). */
  index: number;
  peakIndex: number;
  /** The trading account credited for surfacing it, or null. */
  surfacer: string | null;
  /** SHA-256 (hex) of the AI review's request and response bodies, as the listing recorded them; null when unreviewed. */
  reviewRequestHash: string | null;
  reviewResponseHash: string | null;
  /** Ticker of the asset behind the trend, or null. */
  asset: string | null;
}

export interface Checkpoint {
  /** Observation time, unix seconds. */
  at: number;
  /** Index points. */
  points: number;
  run: number;
}

export interface RegistryState {
  lastRunId: bigint;
  signers: string[];
  threshold: number;
  params: { stalenessLimit: number; coolingWindow: number; retireWindow: number; staleRetireWindow: number; settlementTolerance: number; attentionFloor: number; maxMoveBps: number };
}

interface Listing {
  identifier: string;
  assetClass: number;
  surfacer: string | null;
  reviewRequestHash: string | null;
  reviewResponseHash: string | null;
  asset: string | null;
  createdAt: number;
}

const hex = (b: ArrayLike<number>) => Buffer.from(Uint8Array.from(b as ArrayLike<number>)).toString("hex");
const hashOrNull = (b: ArrayLike<number>) => (Array.from(b as ArrayLike<number>).every((x) => x === 0) ? null : hex(b));
const ticker = (b: ArrayLike<number>) => Buffer.from(Uint8Array.from(b as ArrayLike<number>)).toString("utf8").replace(/\0+$/, "") || null;

export interface RpcEndpointStat {
  label: string;
  calls: number;
  resting: boolean;
}

/** Last known index of trends the registry no longer holds (from the backend's mirrored history). */
export type LastKnown = (identifiers: readonly string[]) => Promise<Map<string, { at: number; points: number; peak: number }>>;

export class ChainReader {
  readonly rpc: Rpc<SolanaRpcApi>;
  private readonly endpoints: Array<{ label: string; calls: number; restUntil: number }>;
  private cache: { at: number; trends: ChainTrend[]; checkpoints: Map<string, Checkpoint[]>; state: RegistryState } | null = null;
  private inflight: Promise<NonNullable<ChainReader["cache"]>> | null = null;
  private readonly listings = new Map<number, Listing>();
  lastKnown: LastKnown | null = null;

  /** Milliseconds; injectable so cache timing can be tested without a real clock. */
  private readonly now: () => number;
  constructor(
    readonly deployment: Deployment,
    opts: { heliusKeys?: string[]; extraUrls?: string[]; rpc?: Rpc<SolanaRpcApi>; log?: (msg: string, fields: Record<string, unknown>) => void; now?: () => number } = {},
    private readonly ttlMs = 15_000,
    private readonly maxStaleMs = 5 * 60_000,
  ) {
    this.now = opts.now ?? Date.now;
    if (opts.rpc) {
      this.rpc = opts.rpc;
      this.endpoints = [];
      this.pool = null;
    } else {
      const transport = poolTransport({ cluster: this.cluster, heliusKeys: opts.heliusKeys, extraUrls: opts.extraUrls, log: opts.log });
      this.rpc = createSolanaRpcFromTransport(transport);
      this.endpoints = transport.endpoints;
      this.pool = transport;
    }
  }

  /** The RPC pool behind `rpc` (null when an `rpc` was given): the read-only relay forwards through its keys and budgets. */
  readonly pool: PoolTransport | null;

  /** Whether the pool holds any endpoint besides Solana's public one (a Helius key or an extra URL), which the relay needs. */
  get keyed(): boolean {
    return this.endpoints.some((e) => e.label !== "public");
  }

  get cluster(): Cluster {
    return this.deployment.cluster;
  }

  get registry(): Address {
    return this.deployment.accounts.registry as Address;
  }

  /** The RPC endpoints' use, by label only (a key's last four characters, never the key). */
  rpcReport(): RpcEndpointStat[] {
    const now = this.now();
    return this.endpoints.map((e) => ({ label: e.label, calls: e.calls, resting: e.restUntil > now }));
  }

  /** Every trend the registry holds (retired ones until their slot is taken over), plus older listings, by number. */
  async trends(): Promise<ChainTrend[]> {
    return (await this.snapshot()).trends;
  }

  /** The newest oracle run the registry accepted. */
  async lastRunId(): Promise<bigint> {
    return (await this.snapshot()).state.lastRunId;
  }

  /** The registry's signer set, threshold and parameters. */
  async registryState(): Promise<RegistryState> {
    return (await this.snapshot()).state;
  }

  /**
   * Seconds without an update after which anyone may retire a trend. A trend retired that late
   * was retired because the oracle stopped updating it, not because its topic faded.
   */
  async staleRetireWindow(): Promise<number> {
    return (await this.registryState()).params.staleRetireWindow;
  }

  /** Status codes (index into STATUS_NAMES) for `ids`, from the cached snapshot. */
  async statuses(ids: readonly string[]): Promise<number[]> {
    const byId = new Map((await this.trends()).map((t) => [t.id, STATUS_NAMES.indexOf(t.status)]));
    return ids.map((id) => byId.get(id) ?? 0);
  }

  /** The trend's recent checkpoints as the registry keeps them (its last 96 observations), oldest first. */
  async checkpoints(id: string): Promise<Checkpoint[]> {
    return (await this.snapshot()).checkpoints.get(id) ?? [];
  }

  /** The chain's head: its slot and that slot's block time (unix seconds). */
  async head(): Promise<{ slot: number; time: number }> {
    const slot = await this.rpc.getSlot(COMMITMENT).send();
    // The pool may ask a node a slot or two behind for the time; a slightly older slot answers then.
    const time = await this.rpc
      .getBlockTime(slot)
      .send()
      .catch(() => this.rpc.getBlockTime(slot - 8n).send());
    return { slot: Number(slot), time: Number(time ?? Math.floor(Date.now() / 1000)) };
  }

  /** A trading account as the API needs it; null when it does not exist. */
  async account(address: string): Promise<(AccountView & { passkey: string | null; createdAt: number }) | null> {
    const a = await tredio.fetchMaybeTradingAccount(this.rpc, address as Address, COMMITMENT);
    if (!a.exists) return null;
    const d = a.data;
    return {
      kind: d.kind,
      wallet: d.wallet,
      label: d.label,
      passkey: d.kind === 1 ? hex(d.passkey) : null,
      usdc: d.usdc,
      createdAt: Number(d.createdAt),
      sessions: d.sessions.filter((s) => s.key !== NO_SURFACER).map((s) => ({ key: s.key, expires: Number(s.expires), dailyCap: s.dailyCap, allowed: s.allowed })),
    };
  }

  /** Whether any account lives at `address`. */
  async exists(address: string): Promise<boolean> {
    const r = await this.rpc.getAccountInfo(address as Address, { ...COMMITMENT, encoding: "base64", dataSlice: { offset: 0, length: 0 } }).send();
    return r.value !== null;
  }

  /** SOL (lamports) held by `address`. */
  async lamports(address: string): Promise<bigint> {
    return BigInt((await this.rpc.getBalance(address as Address, COMMITMENT).send()).value);
  }

  /** The trading account a wallet owns. */
  walletAccount(wallet: string): Promise<Address> {
    return pdas.walletAccount(wallet as Address);
  }

  private async snapshot(): Promise<NonNullable<ChainReader["cache"]>> {
    const age = this.cache ? this.now() - this.cache.at : Infinity;
    if (this.cache && age < this.ttlMs) return this.cache;
    this.inflight ??= this.load().finally(() => {
      this.inflight = null;
    });
    if (this.cache && age < this.maxStaleMs) {
      // The refresh lands in the cache for the next caller; a failed one leaves the snapshot to retry later.
      this.inflight.catch(() => {});
      return this.cache;
    }
    return this.inflight;
  }

  /** Listings never change for a trend number, so each Trend account is read once. */
  private async listingsOf(numbers: number[]): Promise<void> {
    const missing = numbers.filter((n) => !this.listings.has(n));
    for (let i = 0; i < missing.length; i += 100) {
      const batch = missing.slice(i, i + 100);
      const addresses = await Promise.all(batch.map((n) => pdas.trend(n)));
      const accounts = await tredio.fetchAllMaybeTrend(this.rpc, addresses, COMMITMENT);
      accounts.forEach((a, k) => {
        if (!a.exists) return;
        const t = a.data;
        this.listings.set(batch[k]!, {
          identifier: t.identifier,
          assetClass: t.assetClass,
          surfacer: t.surfacer === NO_SURFACER ? null : t.surfacer,
          reviewRequestHash: hashOrNull(t.reviewRequestHash),
          reviewResponseHash: hashOrNull(t.reviewResponseHash),
          asset: ticker(t.asset),
          createdAt: Number(t.createdAt),
        });
      });
    }
  }

  private async load(): Promise<NonNullable<ChainReader["cache"]>> {
    const r = (await tredio.fetchRegistry(this.rpc, this.registry, COMMITMENT)).data;
    const held = r.slots.map((s, slot) => ({ s, slot })).filter(({ s }) => STATUS[s.status] !== undefined);
    const numbers = Array.from({ length: Math.max(0, r.nextNumber - 1) }, (_, i) => i + 1);
    await this.listingsOf(numbers);
    const trends: ChainTrend[] = [];
    const checkpoints = new Map<string, Checkpoint[]>();
    const inSlot = new Set<number>();
    for (const { s, slot } of held) {
      const l = this.listings.get(s.number);
      if (!l) continue;
      inSlot.add(s.number);
      trends.push({
        id: l.identifier,
        identifier: l.identifier,
        number: s.number,
        slot,
        assetClass: s.assetClass,
        status: STATUS_NAMES[s.status] ?? "None",
        createdAt: Number(s.createdAt),
        updatedAt: Number(s.updatedAt),
        statusSince: Number(s.statusSince),
        index: Number(s.index) / INDEX_SCALE,
        peakIndex: Number(s.peak) / INDEX_SCALE,
        surfacer: l.surfacer,
        reviewRequestHash: l.reviewRequestHash,
        reviewResponseHash: l.reviewResponseHash,
        asset: l.asset,
      });
      const ring: Checkpoint[] = [];
      for (let k = 0; k < s.historyLen; k++) {
        const c = s.history[(s.historyHead + k) % s.history.length]!;
        ring.push({ at: Number(c.at), points: Number(c.index) / INDEX_SCALE, run: Number(c.run) });
      }
      checkpoints.set(l.identifier, ring);
    }
    // Older listings whose slot a later trend took over: retired for good.
    const gone = numbers.filter((n) => !inSlot.has(n) && this.listings.has(n));
    const known = gone.length > 0 && this.lastKnown ? await this.lastKnown(gone.map((n) => this.listings.get(n)!.identifier)).catch(() => new Map()) : new Map();
    for (const n of gone) {
      const l = this.listings.get(n)!;
      const k = known.get(l.identifier);
      trends.push({
        id: l.identifier,
        identifier: l.identifier,
        number: n,
        slot: null,
        assetClass: l.assetClass,
        status: "Retired",
        createdAt: l.createdAt,
        updatedAt: k?.at ?? l.createdAt,
        statusSince: k?.at ?? l.createdAt,
        index: k?.points ?? 0,
        peakIndex: k?.peak ?? 0,
        surfacer: l.surfacer,
        reviewRequestHash: l.reviewRequestHash,
        reviewResponseHash: l.reviewResponseHash,
        asset: l.asset,
      });
    }
    trends.sort((a, b) => a.number - b.number);
    const p = r.params;
    const state: RegistryState = {
      lastRunId: r.lastRunId,
      signers: r.signers.slice(0, r.signerCount),
      threshold: r.threshold,
      params: {
        stalenessLimit: Number(p.stalenessLimit),
        coolingWindow: Number(p.coolingWindow),
        retireWindow: Number(p.retireWindow),
        staleRetireWindow: Number(p.staleRetireWindow),
        settlementTolerance: Number(p.settlementTolerance),
        attentionFloor: Number(p.attentionFloor) / INDEX_SCALE,
        maxMoveBps: Number(p.maxMoveBps),
      },
    };
    this.cache = { at: this.now(), trends, checkpoints, state };
    return this.cache;
  }
}

