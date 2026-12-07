// The market maker's cycle. Every cycle it reads the registry, the series and the markets, picks the
// series worth quoting, and for each one collects its seat, mints complete sets when its inventory
// runs low, and replaces a side's quotes (cancels and placements in one transaction) when they
// drift from the ladder around the attention-implied value. Series it stops quoting have their
// quotes pulled; every few cycles it redeems what it holds in ended series.
import type { Address, Instruction, KeyPairSigner, Rpc, SolanaRpcApi } from "@solana/kit";
import { DEFAULT_FAIR_PARAMS, type FairParams, fetchCurrent, fetchRegistryWithExtension, PAUSE, pdas, programAccounts, seatTakingAccounts, send, tredio, upProbability, withRemainingAccounts } from "@tredio/sdk";
import { bestOther, BUY, ladderOf, ordersOf, POST_ONLY, type RestingOrder, seatOf, SELL, SIDE_DOWN, SIDE_UP, type Side } from "./book";
import { explain } from "./config";
import { bidCost, type Candidate, halfSpreadAt, ladders, type Ladder, needsRequote, pickSeries, type QuoteParams, setsToMint, TOKEN, withoutCrossing } from "./quote";

const NO_MARKET = "11111111111111111111111111111111";
const STATUS_ACTIVE = 1;
const MAX_IXS_PER_TX = 8;

export interface EngineConfig {
  quote: QuoteParams;
  maxSeries: number;
  setsPerSeries: number;
  maxBidUsdcPerSeries: number;
  requoteTicks: number;
  stopBeforeExpirySec: number;
  collectMin: number;
  recycleLookbackSec: number;
}

export interface Sent {
  at: number;
  kind: string;
  series: string;
  signature: string;
}

export interface SeriesQuote {
  series: string;
  trend: number;
  window: number;
  tau: number;
  fairUp: number;
  halfSpread: number;
  orders: number;
  up: number;
  down: number;
}

type Log = (fields: Record<string, unknown>, msg: string) => void;
type SeriesAccount = { address: Address; data: tredio.Series };

const units = (n: bigint) => Number(n) / TOKEN;
const computeFor = (n: number) => Math.min(1_400_000, 40_000 + 90_000 * n);

export class Engine {
  /** `openOrders` is what rested at the start of the cycle, read from the markets. */
  lastCycle: { at: number; listed: number; quoted: number; requotes: number; openOrders: number; idle: string | null } | null = null;
  quotes: SeriesQuote[] = [];
  /** The registry's fair-value parameters, as of the last read. */
  fair: FairParams = DEFAULT_FAIR_PARAMS;
  recent: Sent[] = [];
  errors: Array<{ at: number; error: string }> = [];
  sentCount = 0;
  failedCount = 0;

  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly wallet: KeyPairSigner,
    readonly account: Address,
    private readonly registry: Address,
    private readonly cfg: EngineConfig,
    private readonly log: Log,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  private fail(context: string, e: unknown) {
    this.failedCount++;
    const error = `${context}: ${explain(e)}`;
    this.errors.unshift({ at: this.now(), error });
    this.errors.length = Math.min(this.errors.length, 20);
    this.log({ err: error }, "failed");
  }

  private async sendAll(kind: string, series: bigint, ixs: Instruction[]): Promise<boolean> {
    for (let i = 0; i < ixs.length; i += MAX_IXS_PER_TX) {
      const chunk = ixs.slice(i, i + MAX_IXS_PER_TX);
      try {
        const sent = await send(this.rpc, this.wallet, chunk, { computeUnits: computeFor(chunk.length) });
        this.sentCount++;
        this.recent.unshift({ at: this.now(), kind, series: series.toString(), signature: sent.signature });
        this.recent.length = Math.min(this.recent.length, 40);
        this.log({ kind, series: series.toString(), ixs: chunk.length, signature: sent.signature }, "sent");
      } catch (e) {
        this.fail(`${kind} series ${series}`, e);
        return false;
      }
    }
    return true;
  }

  private cancelIx(s: SeriesAccount, position: Address, o: RestingOrder) {
    return tredio.getCancelInstruction({ series: s.address, market: s.data.market, account: this.account, position, signer: this.wallet, side: o.side, dir: o.dir, seq: o.seq });
  }

  private async placeIxs(s: SeriesAccount, position: Address, side: Side, l: Ladder, market: tredio.Market | null): Promise<Instruction[]> {
    const base = { registry: this.registry, series: s.address, market: s.data.market, account: this.account, position, signer: this.wallet, payer: this.wallet, side, tif: POST_ONLY, maxFills: 1 };
    // Without a seat in a market whose seats are all taken, each placement names the weakest
    // seat's owner: the first rest that locks more takes that seat (the rest then use it).
    const take = market ? await seatTakingAccounts(market, this.account, s.data.id) : [];
    const place = async (dir: typeof BUY | typeof SELL, tick: number, size: bigint) => withRemainingAccounts(await tredio.getPlaceInstructionAsync({ ...base, dir, tick, size }), take);
    // Asks first: they need no USDC, and a cancelled bid's USDC is already back when the bids go in.
    const asks = await Promise.all(l.asks.map((a) => place(SELL, a.tick, a.size)));
    const bids = await Promise.all(l.bids.map((b) => place(BUY, b.tick, b.size)));
    return [...asks, ...bids];
  }

  private async read() {
    const [reg, series, acct, config] = await Promise.all([
      fetchRegistryWithExtension(this.rpc, this.registry),
      programAccounts(this.rpc, tredio.SERIES_DISCRIMINATOR, tredio.getSeriesDecoder()),
      tredio.fetchTradingAccount(this.rpc, this.account),
      pdas.config().then((a) => tredio.fetchConfig(this.rpc, a)),
    ]);
    // Quotes rest only within the band of the fair value the program computes, under the registry's parameters.
    this.fair = reg.fair;
    return { reg: reg.data, series, acct: acct.data, paused: config.data.paused };
  }

  /** One quoting cycle. */
  async cycle(): Promise<void> {
    const now = this.now();
    const { reg, series, acct, paused } = await this.read();
    const listed = series.filter((s) => s.data.market !== NO_MARKET && s.data.outcome === 0 && Number(s.data.expiry) > now);
    // While the book is paused no order can be placed (the program answers Paused), so the house waits:
    // its resting quotes stay, and nobody can take them until the book resumes.
    if (paused & PAUSE.BOOK) {
      this.quotes = [];
      this.lastCycle = { at: now, listed: listed.length, quoted: 0, requotes: 0, openOrders: this.lastCycle?.openOrders ?? 0, idle: "the book is paused; quotes resume with it" };
      return;
    }
    const staleness = Number(reg.params.stalenessLimit);
    const candidates: Array<Candidate & { s: SeriesAccount; index: number }> = listed.map((s) => {
      const slot = reg.slots[s.data.slot];
      const same = slot !== undefined && slot.number === s.data.trendNumber;
      return {
        s,
        id: s.data.id,
        window: Number(s.data.window),
        tau: Number(s.data.expiry) - now,
        opening: Number(s.data.openingIndex) / 1e6,
        reportAge: same ? now - Number(slot.updatedAt) : Number.POSITIVE_INFINITY,
        active: same && slot.status === STATUS_ACTIVE,
        // A clamped report leaves the raw value ahead of the index until the next reports catch up.
        catchingUp: same && slot.raw !== slot.index,
        index: same ? Number(slot.index) : 0,
      };
    });
    const picked = pickSeries(candidates, { maxSeries: this.cfg.maxSeries, stopBeforeExpirySec: this.cfg.stopBeforeExpirySec, stalenessLimit: staleness });
    const pickedIds = new Set(picked.map((p) => p.id));

    const positionsAt = await Promise.all(listed.map((s) => pdas.position(this.account, s.data.id)));
    const [markets, positions] = await Promise.all([
      listed.length ? tredio.fetchAllMaybeMarket(this.rpc, listed.map((s) => s.data.market)) : Promise.resolve([]),
      listed.length ? fetchCurrent(this.rpc, positionsAt, tredio.getPositionDecoder()) : Promise.resolve([]),
    ]);
    const view = new Map(
      listed.map((s, i) => {
        const m = markets[i]!;
        const p = positions[i]!;
        const seat = m.exists ? seatOf(m.data, this.account) : -1;
        return [s.data.id, { market: m.exists ? m.data : null, seat, orders: m.exists ? ordersOf(m.data, seat) : [], position: positionsAt[i]!, held: p }] as const;
      }),
    );

    // Pull quotes from series no longer worth quoting (close to expiry, stale, or crowded out).
    for (const s of listed) {
      const v = view.get(s.data.id)!;
      if (pickedIds.has(s.data.id) || v.orders.length === 0) continue;
      await this.sendAll("pull", s.data.id, v.orders.map((o) => this.cancelIx(s, v.position, o)));
    }

    const restingBids = (orders: RestingOrder[]) => orders.filter((o) => o.dir === BUY).reduce((a, o) => a + bidCost(o.size, o.tick), 0n);
    const totalBids = picked.reduce((a, p) => a + restingBids(view.get(p.id)!.orders), 0n);
    const perSeries = picked.length ? Math.min(this.cfg.maxBidUsdcPerSeries, units(acct.usdc + totalBids) / picked.length) : 0;
    let free = acct.usdc;
    let requotes = 0;
    const quotes: SeriesQuote[] = [];

    for (const p of picked) {
      const s = p.s;
      const v = view.get(p.id)!;
      try {
        const seat = v.seat >= 0 && v.market ? v.market.seats[v.seat]! : null;
        const askTokens = (side: Side) => v.orders.filter((o) => o.side === side && o.dir === SELL).reduce((a, o) => a + o.size, 0n);
        let up = (v.held?.up ?? 0n) + askTokens(SIDE_UP);
        let down = (v.held?.down ?? 0n) + askTokens(SIDE_DOWN);

        // Collect the seat (fills land there) and mint sets when inventory runs low; the amounts
        // count only once the transaction lands.
        const prep: Instruction[] = [];
        const min = BigInt(Math.round(this.cfg.collectMin * TOKEN));
        const collect = seat !== null && (seat.usdc >= min || seat.up >= min || seat.down >= min);
        if (collect) prep.push(tredio.getCollectInstruction({ series: s.address, market: s.data.market, account: this.account, position: v.position, payer: this.wallet }));
        const spare = units(free + (collect ? seat!.usdc : 0n)) - perSeries;
        // Complete sets mint only while series are not paused (the program answers Paused).
        const mint = paused & PAUSE.SERIES ? 0n : setsToMint({ up: units(up + (collect ? seat!.up : 0n)), down: units(down + (collect ? seat!.down : 0n)) }, this.cfg.setsPerSeries, spare);
        if (mint > 0n) prep.push(await tredio.getMintSetsInstructionAsync({ registry: this.registry, series: s.address, account: this.account, position: v.position, signer: this.wallet, payer: this.wallet, amount: mint }));
        if (prep.length && (await this.sendAll(mint > 0n ? "mint" : "collect", p.id, prep))) {
          if (collect) {
            up += seat!.up;
            down += seat!.down;
            free += seat!.usdc;
          }
          up += mint;
          down += mint;
          free -= mint;
        }

        const fairUp = upProbability(p.index, Number(s.data.openingIndex), p.tau, this.fair);
        const half = halfSpreadAt(this.cfg.quote, { tau: p.tau, window: p.window, reportAge: p.reportAge });
        const budget = Math.min(perSeries, units(free + restingBids(v.orders)));
        const want = ladders(fairUp, half, { up: units(up), down: units(down), usdc: budget }, this.cfg.quote);
        for (const side of [SIDE_UP, SIDE_DOWN] as const) {
          const other = (dir: typeof BUY | typeof SELL) => (v.market ? bestOther(v.market, side, dir, v.seat) : null);
          const wanted = withoutCrossing(side === SIDE_UP ? want.up : want.down, other(BUY), other(SELL));
          if (!needsRequote(ladderOf(v.orders, side), wanted, this.cfg.requoteTicks)) continue;
          const mine = v.orders.filter((o) => o.side === side);
          const ixs = [...mine.map((o) => this.cancelIx(s, v.position, o)), ...(await this.placeIxs(s, v.position, side, wanted, v.market))];
          if (ixs.length && (await this.sendAll("quote", p.id, ixs))) requotes++;
        }
        const placedBids = want.up.bids.concat(want.down.bids).reduce((a, l) => a + bidCost(l.size, l.tick), 0n);
        free = free + restingBids(v.orders) - placedBids;
        quotes.push({
          series: p.id.toString(),
          trend: s.data.trendNumber,
          window: p.window,
          tau: p.tau,
          fairUp: Math.round(fairUp * 1e4) / 1e4,
          halfSpread: Math.round(half * 1e4) / 1e4,
          orders: want.up.bids.length + want.up.asks.length + want.down.bids.length + want.down.asks.length,
          up: units(up),
          down: units(down),
        });
      } catch (e) {
        this.fail(`series ${p.id}`, e);
      }
    }

    this.quotes = quotes;
    const idle = picked.length
      ? null
      : listed.length
        ? `${listed.length} open series with a market, none quotable (stale or retired trend, at the index cap, or within ${this.cfg.stopBeforeExpirySec}s of expiry)`
        : "no open series with a market";
    const openOrders = [...view.values()].reduce((a, v) => a + v.orders.length, 0);
    this.lastCycle = { at: now, listed: listed.length, quoted: picked.length, requotes, openOrders, idle };
  }

  /** Cancels, collects and redeems what the house holds in series that ended. */
  async recycle(): Promise<number> {
    const now = this.now();
    const series = await programAccounts(this.rpc, tredio.SERIES_DISCRIMINATOR, tredio.getSeriesDecoder());
    const ended = series.filter((s) => Number(s.data.expiry) <= now && Number(s.data.expiry) > now - this.cfg.recycleLookbackSec);
    if (!ended.length) return 0;
    const positionsAt = await Promise.all(ended.map((s) => pdas.position(this.account, s.data.id)));
    // An older-layout position reads as absent: it cannot be decoded, so it is left as it is.
    const positions = await fetchCurrent(this.rpc, positionsAt, tredio.getPositionDecoder());
    let done = 0;
    for (const [i, s] of ended.entries()) {
      const pos = positions[i]!;
      if (!pos) continue;
      const m = s.data.market !== NO_MARKET ? await tredio.fetchMaybeMarket(this.rpc, s.data.market) : null;
      const market = m?.exists ? m.data : null;
      const seatIndex = market ? seatOf(market, this.account) : -1;
      const orders = market ? ordersOf(market, seatIndex) : [];
      const seat = market && seatIndex >= 0 ? market.seats[seatIndex]! : null;
      let up = pos.up;
      let down = pos.down;
      const ixs: Instruction[] = orders.map((o) => this.cancelIx(s, positionsAt[i]!, o));
      for (const o of orders) if (o.dir === SELL) o.side === SIDE_UP ? (up += o.size) : (down += o.size);
      if (seat) {
        ixs.push(tredio.getCollectInstruction({ series: s.address, market: s.data.market, account: this.account, position: positionsAt[i]!, payer: this.wallet }));
        up += seat.up;
        down += seat.down;
      }
      const sets = up < down ? up : down;
      const base = { series: s.address, account: this.account, position: positionsAt[i]!, signer: this.wallet };
      if (sets > 0n) ixs.push(tredio.getRedeemSetsInstruction({ ...base, amount: sets }));
      if (s.data.outcome !== 0 && (up > sets || down > sets)) ixs.push(tredio.getRedeemWinningsInstruction({ ...base, up: up - sets, down: down - sets }));
      if (!ixs.length) continue;
      if (await this.sendAll("redeem", s.data.id, ixs)) done++;
    }
    return done;
  }

  /** Cancels every resting quote in open markets. */
  async pullAll(): Promise<void> {
    const now = this.now();
    const series = await programAccounts(this.rpc, tredio.SERIES_DISCRIMINATOR, tredio.getSeriesDecoder());
    for (const s of series.filter((x) => x.data.market !== NO_MARKET && Number(x.data.expiry) > now - 3600)) {
      const m = await tredio.fetchMaybeMarket(this.rpc, s.data.market);
      if (!m.exists) continue;
      const orders = ordersOf(m.data, seatOf(m.data, this.account));
      if (!orders.length) continue;
      const position = await pdas.position(this.account, s.data.id);
      await this.sendAll("pull", s.data.id, orders.map((o) => this.cancelIx(s, position, o)));
    }
  }
}
