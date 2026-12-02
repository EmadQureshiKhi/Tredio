// What every persona sees, read once for all of them and kept for a few seconds: the registry's
// trends, each trend's newest series with a market and its best prices, and the coin curves.
import { type Address, getBase58Decoder, getBase64Encoder, type Decoder, type ReadonlyUint8Array, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { programAccounts, TREDIO_PROGRAM_ADDRESS, tredio, upProbability } from "@tredio/sdk";
import type { Book, SeriesView, TrendView } from "./plan";

const NO_MARKET = "11111111111111111111111111111111";
const STATUS_ACTIVE = 1;
const STAGE_READY = 1;
/** Series this close to expiry are left alone. */
const MIN_TAU_SEC = 90;
/** A report this close to going stale is treated as stale (a transaction takes a few seconds to land). */
const FRESH_MARGIN_SEC = 30;

export interface World {
  at: number;
  trends: TrendView[];
  /** Every series by id, for holdings outside the trends' newest ones. */
  series: Map<bigint, { address: Address; data: tredio.Series }>;
  stalenessLimit: number;
}

type MarketBooks = Pick<tredio.Market, "books" | "len">;

/** The best order of a book (book index: 0 Up bids, 1 Up asks, 2 Down bids, 3 Down asks). */
export function best(m: MarketBooks, b: number): { tick: number; tokens: number } | null {
  const n = m.len[b] ?? 0;
  const o = n > 0 ? m.books[b]?.[n - 1] : undefined;
  return o ? { tick: o.tick, tokens: Number(o.size) / 1e6 } : null;
}

export function booksOf(m: MarketBooks): { up: Book; down: Book } {
  return { up: { bestBid: best(m, 0), bestAsk: best(m, 1) }, down: { bestBid: best(m, 2), bestAsk: best(m, 3) } };
}

/** Accounts of one type whose first field (after the discriminator) is `owner`. */
export async function ownedBy<T>(rpc: Rpc<SolanaRpcApi>, discriminator: ReadonlyUint8Array, decoder: Decoder<T>, owner: Address): Promise<T[]> {
  const b58 = getBase58Decoder();
  const res = await rpc
    .getProgramAccounts(TREDIO_PROGRAM_ADDRESS, {
      encoding: "base64",
      filters: [{ memcmp: { offset: 0n, bytes: b58.decode(discriminator) as never, encoding: "base58" } }, { memcmp: { offset: 8n, bytes: owner as never, encoding: "base58" } }],
    })
    .send();
  const b64 = getBase64Encoder();
  return (res as unknown as Array<{ account: { data: [string, string] } }>).map((a) => decoder.decode(b64.encode(a.account.data[0])));
}

export class WorldReader {
  private cached: World | null = null;

  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly registry: Address,
    private readonly ttlSec = 10,
  ) {}

  async read(now: number): Promise<World> {
    if (this.cached && now - this.cached.at < this.ttlSec) return this.cached;
    const [reg, series, curves] = await Promise.all([
      tredio.fetchRegistry(this.rpc, this.registry),
      programAccounts(this.rpc, tredio.SERIES_DISCRIMINATOR, tredio.getSeriesDecoder()),
      programAccounts(this.rpc, tredio.CURVE_DISCRIMINATOR, tredio.getCurveDecoder()),
    ]);
    const stalenessLimit = Number(reg.data.params.stalenessLimit);
    const live = reg.data.slots.map((s, slot) => ({ s, slot })).filter(({ s }) => s.number > 0 && s.status === STATUS_ACTIVE);
    // Each trend's newest series that has a market and is not about to expire.
    const newest = new Map<number, { address: Address; data: tredio.Series }>();
    for (const x of series) {
      const d = x.data;
      if (d.outcome !== 0 || d.market === NO_MARKET || Number(d.expiry) - now < MIN_TAU_SEC) continue;
      const have = newest.get(d.trendNumber);
      if (!have || d.expiry > have.data.expiry) newest.set(d.trendNumber, x);
    }
    const picked = live.map(({ s }) => newest.get(s.number)).filter((x): x is { address: Address; data: tredio.Series } => x !== undefined);
    const markets = picked.length ? await tredio.fetchAllMaybeMarket(this.rpc, picked.map((x) => x.data.market)) : [];
    const books = new Map(picked.map((x, i) => [x.data.trendNumber, markets[i]!.exists ? booksOf(markets[i]!.data) : null]));
    const coins = new Set(curves.filter((c) => c.data.stage !== STAGE_READY).map((c) => c.data.trendNumber));

    const trends: TrendView[] = live.map(({ s, slot }) => {
      const index = Number(s.index);
      const sr = newest.get(s.number);
      const b = books.get(s.number);
      let view: SeriesView | null = null;
      if (sr && b) {
        const opening = Number(sr.data.openingIndex);
        view = { id: sr.data.id, fairUp: upProbability(index, opening, Number(sr.data.expiry) - now), move: (index - opening) / 1e6, ...b };
      }
      return { number: s.number, slot, index: index / 1e6, tradable: now - Number(s.updatedAt) <= stalenessLimit - FRESH_MARGIN_SEC, series: view, coin: coins.has(s.number) };
    });
    this.cached = { at: now, trends, series: new Map(series.map((x) => [x.data.id, x])), stalenessLimit };
    return this.cached;
  }
}
