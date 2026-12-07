// One read of everything the keeper acts on: the registry, series and their heads, perp markets
// and positions, curves, the markets of expired series, and empty outcome positions.
import { type Address, type Decoder, fetchEncodedAccount, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { countMarker, fetchCurrent, type Identifiers, pdas, type PoolExtension, poolExtensionOf, programAccounts, readRegistry, type RegistryView, tredio } from "@tredio/sdk";

export interface Snapshot {
  now: number;
  registry: RegistryView;
  series: Array<{ address: Address; data: tredio.Series }>;
  heads: Array<{ address: Address; data: tredio.SeriesHead }>;
  perpMarkets: Array<{ address: Address; data: tredio.PerpMarket }>;
  positions: Array<{ address: Address; data: tredio.PerpPosition }>;
  curves: Array<{ address: Address; data: tredio.Curve }>;
  /** Markets of series that expired, keyed by series id. */
  expiredMarkets: Map<bigint, tredio.Market>;
  /** Markets of open series, read every `LIVE_MARKETS_EVERY_SEC` for pruning (empty in between), keyed by series id. */
  liveMarkets: Map<bigint, tredio.Market>;
  /** Outcome positions holding no tokens (they close once their series is settled or void). */
  emptyPositions: Array<{ address: Address; data: tredio.Position }>;
  /** The pool's extension (its aggregates, rules and insurance), or null before `resize_pool`. */
  poolExt: PoolExtension | null;
  /**
   * For open positions filled before the aggregates began (`poolExt.since`): the epoch their count
   * marker records, or null without one. The keeper registers those not counted in the current epoch.
   */
  legacy: Map<Address, bigint | null>;
}

/** Position layout: discriminator, account, series, then the Up and Down balances. */
const UP_OFFSET = 8 + 32 + 8;
const ZERO = new Uint8Array(8);

/** How often the open markets are read for pruning. */
export const LIVE_MARKETS_EVERY_SEC = 600;
let lastLiveRead = 0;

/**
 * Accounts a scan found, by kind. A provider's program scan sometimes leaves accounts out of an answer
 * (Helius on devnet, 2026-12-06: about half of its answers missed two of 86 trading accounts, and one of
 * 40 perp positions), so an account an earlier scan found is read again directly while a scan misses it,
 * until it is closed: a position due for liquidation or a series due for settlement is never skipped
 * for a pass because of the scan.
 */
export class Remembered {
  private readonly seen = new Map<string, Set<Address>>();

  async complete<T>(kind: string, rpc: Rpc<SolanaRpcApi>, decoder: Decoder<T>, scanned: Array<{ address: Address; data: T }>): Promise<Array<{ address: Address; data: T }>> {
    const seen = this.seen.get(kind) ?? new Set<Address>();
    this.seen.set(kind, seen);
    for (const a of scanned) seen.add(a.address);
    const have = new Set(scanned.map((a) => a.address));
    const missing = [...seen].filter((a) => !have.has(a));
    if (missing.length === 0) return scanned;
    const read = await fetchCurrent(rpc, missing, decoder);
    const extra: Array<{ address: Address; data: T }> = [];
    missing.forEach((address, i) => {
      const data = read[i];
      if (data) extra.push({ address, data });
      else seen.delete(address); // closed (or of an older layout): forgotten
    });
    return [...scanned, ...extra];
  }
}
const remembered = new Remembered();

export async function snapshot(rpc: Rpc<SolanaRpcApi>, registry: Address, ids: Identifiers, now = Math.floor(Date.now() / 1000)): Promise<Snapshot> {
  const [reg, scannedSeries, heads, perpMarkets, scannedPositions, curves, emptyPositions] = await Promise.all([
    readRegistry(rpc, registry, ids, now),
    programAccounts(rpc, tredio.SERIES_DISCRIMINATOR, tredio.getSeriesDecoder()),
    programAccounts(rpc, tredio.SERIES_HEAD_DISCRIMINATOR, tredio.getSeriesHeadDecoder()),
    programAccounts(rpc, tredio.PERP_MARKET_DISCRIMINATOR, tredio.getPerpMarketDecoder()),
    programAccounts(rpc, tredio.PERP_POSITION_DISCRIMINATOR, tredio.getPerpPositionDecoder()),
    programAccounts(rpc, tredio.CURVE_DISCRIMINATOR, tredio.getCurveDecoder()),
    programAccounts(rpc, tredio.POSITION_DISCRIMINATOR, tredio.getPositionDecoder(), undefined, [
      { dataSize: tredio.getPositionSize() },
      { offset: UP_OFFSET, bytes: ZERO },
      { offset: UP_OFFSET + 8, bytes: ZERO },
    ]),
  ]);
  const [series, positions] = await Promise.all([
    remembered.complete("series", rpc, tredio.getSeriesDecoder(), scannedSeries),
    remembered.complete("perp positions", rpc, tredio.getPerpPositionDecoder(), scannedPositions),
  ]);
  // Open markets are read now and then, not every pass: only to prune orders the index left behind.
  const liveMarkets = new Map<bigint, tredio.Market>();
  if (now - lastLiveRead >= LIVE_MARKETS_EVERY_SEC) {
    lastLiveRead = now;
    const open = series.filter((s) => s.data.market !== "11111111111111111111111111111111" && s.data.outcome === 0 && Number(s.data.expiry) > now);
    const read = await tredio.fetchAllMaybeMarket(rpc, open.map((s) => s.data.market));
    open.forEach((s, i) => {
      const m = read[i];
      if (m?.exists) liveMarkets.set(s.data.id, m.data);
    });
  }
  const expiredMarkets = new Map<bigint, tredio.Market>();
  const expired = series.filter((s) => s.data.market !== "11111111111111111111111111111111" && Number(s.data.expiry) <= now);
  for (const s of expired.slice(0, 20)) {
    const m = await tredio.fetchMaybeMarket(rpc, s.data.market);
    if (m.exists) expiredMarkets.set(s.data.id, m.data);
  }
  const pool = await fetchEncodedAccount(rpc, await pdas.pool(), { commitment: "confirmed" });
  const poolExt = pool.exists ? poolExtensionOf(pool.data as Uint8Array) : null;
  const legacy = await legacyMarkers(rpc, poolExt, positions);
  return { now, registry: reg, series, heads, perpMarkets, positions, curves, expiredMarkets, liveMarkets, emptyPositions, poolExt, legacy };
}

/** The count markers of open positions filled before the pool's aggregates began. */
async function legacyMarkers(rpc: Rpc<SolanaRpcApi>, ext: PoolExtension | null, positions: Array<{ address: Address; data: tredio.PerpPosition }>): Promise<Map<Address, bigint | null>> {
  const out = new Map<Address, bigint | null>();
  if (!ext) return out;
  const legacy = positions.filter((p) => (p.data.state === 1 || p.data.state === 2) && p.data.openedAt <= ext.since);
  const markers = await Promise.all(legacy.map((p) => countMarker(p.address)));
  for (let i = 0; i < legacy.length; i += 100) {
    const read = await tredio.fetchAllMaybePerpCounted(rpc, markers.slice(i, i + 100), { commitment: "confirmed" });
    read.forEach((m, k) => out.set(legacy[i + k]!.address, m.exists ? m.data.epoch : null));
  }
  return out;
}
