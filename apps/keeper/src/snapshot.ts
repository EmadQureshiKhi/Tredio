// One read of everything the keeper acts on: the registry, series and their heads, perp markets
// and positions, curves, the markets of expired series, and empty outcome positions.
import type { Address, Rpc, SolanaRpcApi } from "@solana/kit";
import { type Identifiers, programAccounts, readRegistry, type RegistryView, tredio } from "@tredio/sdk";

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
}

/** Position layout: discriminator, account, series, then the Up and Down balances. */
const UP_OFFSET = 8 + 32 + 8;
const ZERO = new Uint8Array(8);

/** How often the open markets are read for pruning. */
export const LIVE_MARKETS_EVERY_SEC = 600;
let lastLiveRead = 0;

export async function snapshot(rpc: Rpc<SolanaRpcApi>, registry: Address, ids: Identifiers, now = Math.floor(Date.now() / 1000)): Promise<Snapshot> {
  const [reg, series, heads, perpMarkets, positions, curves, emptyPositions] = await Promise.all([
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
  return { now, registry: reg, series, heads, perpMarkets, positions, curves, expiredMarkets, liveMarkets, emptyPositions };
}
