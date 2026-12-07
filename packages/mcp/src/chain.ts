/**
 * What the server reads from the Tredio program: the registry (cached for a few seconds, it is one
 * large account), trends, series by window, order books, trading accounts and the accounts a
 * trading account owns (found with getProgramAccounts filters on the owner field).
 */
import { type Address, fetchEncodedAccount, getAddressEncoder, type Decoder, type ReadonlyUint8Array, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { anchoredBuyTick, anchoredSellTick, DEFAULT_FAIR_PARAMS_WAD, type FairParamsWad, fairUpUsdc, fetchRegistryWithExtension, Identifiers, pdas, programAccounts, STATUS, tredio } from "@tredio/sdk";
import { fromUnits, points, tickPrice, usdc } from "./units";

export interface Deployment {
  cluster: "devnet" | "mainnet";
  explorer?: string;
  programs: { tredio: string; faucet?: string };
  accounts: { config: string; vault: string; registry: string; pool: string; usdcMint: string };
  roles?: Record<string, string>;
  oracle?: { signers: string[]; threshold: number };
  params?: Record<string, unknown>;
}

export const NO_ADDRESS = "11111111111111111111111111111111";
export const WINDOW_NAMES: Record<string, number> = { "15m": 900, "24h": 86_400, "7d": 604_800 };
export const windowName = (sec: number | bigint) => Object.entries(WINDOW_NAMES).find(([, s]) => s === Number(sec))?.[0] ?? `${Number(sec)}s`;
export const OUTCOMES = ["open", "up", "down", "void"] as const;
export const SESSION_ACTIONS = ["mint_sets", "redeem", "place_order", "cancel_order", "perp_order", "seat_transfer", "coin_trade", "claim"] as const;
export const ACTION = { MINT_SETS: 0, REDEEM: 1, PLACE_ORDER: 2, CANCEL_ORDER: 3, PERP_ORDER: 4, SEAT_TRANSFER: 5, COIN_TRADE: 6, CLAIM: 7 } as const;
const PERP_STATES = ["pending_open", "open", "pending_close"] as const;
const CURVE_STAGES = ["open", "ready_to_graduate", "graduated"] as const;
const LABELS = ["person", "house", "bot"] as const;

/** A registry slot holding a listed trend, with its identifier. */
export interface LiveTrend {
  slot: number;
  number: number;
  identifier: string;
  status: string;
  slotData: tredio.Slot;
}

export class Chain {
  readonly ids: Identifiers;
  private reg: { at: number; value: Promise<tredio.Registry> } | null = null;
  /** The registry's fair-value parameters as of its last read (today's constants until the admin sets them). */
  fair: FairParamsWad = DEFAULT_FAIR_PARAMS_WAD;
  private cfg: { at: number; value: Promise<tredio.Config> } | null = null;

  constructor(
    readonly rpc: Rpc<SolanaRpcApi>,
    readonly deployment: Deployment,
    readonly now: () => number = () => Math.floor(Date.now() / 1000),
    private readonly cacheMs = 3_000,
  ) {
    this.ids = new Identifiers(rpc);
  }

  get registryAddress() {
    return this.deployment.accounts.registry as Address;
  }

  /** The registry, cached for a few seconds; `fresh` reads it again. */
  registry(fresh = false): Promise<tredio.Registry> {
    if (fresh || !this.reg || Date.now() - this.reg.at > this.cacheMs) {
      const value = fetchRegistryWithExtension(this.rpc, this.registryAddress).then((a) => {
        this.fair = a.fairWad;
        return a.data;
      });
      value.catch(() => (this.reg = null));
      this.reg = { at: Date.now(), value };
    }
    return this.reg.value;
  }

  config(): Promise<tredio.Config> {
    if (!this.cfg || Date.now() - this.cfg.at > 60_000) {
      const value = tredio.fetchConfig(this.rpc, this.deployment.accounts.config as Address).then((a) => a.data);
      value.catch(() => (this.cfg = null));
      this.cfg = { at: Date.now(), value };
    }
    return this.cfg.value;
  }

  /** Every listed trend in the registry (retired ones included). */
  async trends(): Promise<LiveTrend[]> {
    const r = await this.registry();
    const out: LiveTrend[] = [];
    for (let slot = 0; slot < r.slots.length; slot++) {
      const s = r.slots[slot]!;
      const status = STATUS[s.status];
      if (!status) continue;
      out.push({ slot, number: s.number, identifier: await this.ids.get(s.number), status, slotData: s });
    }
    return out;
  }

  /** A trend by identifier, or by number written as `#7` or `7`. */
  async trend(idOrNumber: string): Promise<LiveTrend> {
    const q = idOrNumber.trim().toLowerCase();
    const n = /^#?(\d+)$/.exec(q);
    const all = await this.trends();
    const hit = all.find((t) => (n ? t.number === Number(n[1]) : t.identifier === q));
    if (!hit) throw new Error(`no trend ${JSON.stringify(idOrNumber)} in the registry; list_trends shows the listed ones`);
    return hit;
  }

  /** Series windows the program opens: 24h and 7d, and the short test window when the config sets one. */
  async windows(): Promise<number[]> {
    const c = await this.config();
    return [...(c.testWindow > 0n ? [Number(c.testWindow)] : []), 86_400, 604_800];
  }

  async latestSeries(trendNumber: number, window: number): Promise<tredio.Series | null> {
    const head = await tredio.fetchMaybeSeriesHead(this.rpc, await pdas.head(trendNumber, window));
    if (!head.exists) return null;
    return this.series(head.data.latest);
  }

  async series(id: bigint | number): Promise<tredio.Series | null> {
    const s = await tredio.fetchMaybeSeries(this.rpc, await pdas.series(id));
    return s.exists ? s.data : null;
  }

  async market(address: string): Promise<tredio.Market | null> {
    if (address === NO_ADDRESS) return null;
    const m = await tredio.fetchMaybeMarket(this.rpc, address as Address);
    return m.exists ? m.data : null;
  }

  async tradingAccount(address: Address): Promise<tredio.TradingAccount | null> {
    const a = await fetchEncodedAccount(this.rpc, address);
    if (!a.exists || a.programAddress !== this.deployment.programs.tredio) return null;
    const disc = tredio.TRADING_ACCOUNT_DISCRIMINATOR;
    if (!disc.every((b, i) => a.data[i] === b)) return null;
    if (a.data.length !== tredio.getTradingAccountSize()) throw new Error(`${address} is a trading account of an older layout (${a.data.length} bytes) that this server does not read`);
    return tredio.getTradingAccountDecoder().decode(a.data);
  }

  /**
   * A trading account's outcome positions in every layout: the fields read here (account, series,
   * Up, Down) sit at the same offsets in each, so the size is not filtered.
   */
  positionsOf(owner: Address): Promise<Array<{ address: Address; data: { series: bigint; up: bigint; down: bigint } }>> {
    const decoder = {
      decode: (b: ReadonlyUint8Array | Uint8Array) => {
        const u = Uint8Array.from(b as Uint8Array);
        const dv = new DataView(u.buffer);
        return { series: dv.getBigUint64(40, true), up: dv.getBigUint64(48, true), down: dv.getBigUint64(56, true) };
      },
    } as unknown as Decoder<{ series: bigint; up: bigint; down: bigint }>;
    return programAccounts(this.rpc, tredio.POSITION_DISCRIMINATOR, decoder, this.deployment.programs.tredio as Address, [{ offset: 8, bytes: getAddressEncoder().encode(owner) }]);
  }

  /** An outcome position's Up and Down (the same offsets in every position layout), or null. */
  async positionBalances(address: Address): Promise<{ up: bigint; down: bigint } | null> {
    const a = await fetchEncodedAccount(this.rpc, address);
    if (!a.exists || a.data.length < 64) return null;
    const dv = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
    return { up: dv.getBigUint64(48, true), down: dv.getBigUint64(56, true) };
  }

  /**
   * Program accounts of one type whose owner field (at byte 8) is `owner`, in the current layout
   * only: accounts of an older, smaller layout are filtered out by size before decoding.
   */
  owned<T>(discriminator: ReadonlyUint8Array, decoder: Decoder<T>, size: number, owner: Address): Promise<Array<{ address: Address; data: T }>> {
    return programAccounts(this.rpc, discriminator, decoder, this.deployment.programs.tredio as Address, [{ dataSize: size }, { offset: 8, bytes: getAddressEncoder().encode(owner) }]);
  }
}

/** Whether a slot's index is fresh enough for new series, session orders and perps. */
export function freshness(r: tredio.Registry, s: tredio.Slot, now: number) {
  const age = now - Number(s.updatedAt);
  return { updatedAt: Number(s.updatedAt), ageSeconds: age, stalenessLimitSeconds: Number(r.params.stalenessLimit), fresh: age <= Number(r.params.stalenessLimit) };
}

/** The slot's checkpoints, oldest first. */
export function checkpoints(s: tredio.Slot) {
  const out: tredio.Checkpoint[] = [];
  for (let k = 0; k < s.historyLen; k++) out.push(s.history[(s.historyHead + k) % s.history.length]!);
  return out;
}

export const hex = (b: ReadonlyUint8Array) => Buffer.from(Uint8Array.from(b as Uint8Array)).toString("hex");
const isZero = (b: ReadonlyUint8Array) => Array.from(b as Uint8Array).every((x) => x === 0);

export function slotJson(r: tredio.Registry, t: LiveTrend, now: number) {
  const s = t.slotData;
  return {
    identifier: t.identifier,
    number: t.number,
    slot: t.slot,
    status: t.status,
    index: points(s.index),
    rawProposal: points(s.raw),
    peakIndex: points(s.peak),
    statusSince: Number(s.statusSince),
    listedAt: Number(s.createdAt),
    ...freshness(r, s, now),
  };
}

export function trendAccountJson(a: tredio.Trend) {
  const asset = Buffer.from(Uint8Array.from(a.asset as Uint8Array)).toString("utf8").replace(/\0+$/, "");
  return {
    surfacer: a.surfacer === NO_ADDRESS ? null : a.surfacer,
    assetClass: ["crypto", "equity", "commodity", "fx", "person", "politics", "topic"][a.assetClass] ?? String(a.assetClass),
    asset: asset || null,
    reviewRequestHash: isZero(a.reviewRequestHash) ? null : hex(a.reviewRequestHash),
    reviewResponseHash: isZero(a.reviewResponseHash) ? null : hex(a.reviewResponseHash),
    createdAt: Number(a.createdAt),
  };
}

export function seriesJson(s: tredio.Series, now: number) {
  return {
    series: s.id.toString(),
    trendNumber: s.trendNumber,
    window: windowName(s.window),
    number: s.number,
    openedAt: Number(s.openedAt),
    expiry: Number(s.expiry),
    secondsToExpiry: Math.max(0, Number(s.expiry) - now),
    trading: s.outcome === 0 && now < Number(s.expiry),
    openingIndex: points(s.openingIndex),
    outcome: OUTCOMES[s.outcome] ?? String(s.outcome),
    settlementIndex: s.outcome === 1 || s.outcome === 2 ? points(s.settlementIndex) : null,
    upSupply: usdc(s.upSupply),
    downSupply: usdc(s.downSupply),
    backingUsdc: usdc(s.backing),
    market: s.market === NO_ADDRESS ? null : s.market,
    upMint: s.upMint,
    downMint: s.downMint,
  };
}

export type BookSide = "up" | "down";
const BOOK = { up: { bids: 0, asks: 1 }, down: { bids: 2, asks: 3 } } as const;

/** One book of a market, best first: the program keeps the best order last. */
export function bookOrders(m: tredio.Market, side: BookSide, kind: "bids" | "asks"): tredio.Order[] {
  const b = BOOK[side][kind];
  return m.books[b]!.slice(0, m.len[b]!).reverse();
}

export function bestTick(m: tredio.Market, side: BookSide, kind: "bids" | "asks"): number | null {
  const b = BOOK[side][kind];
  const n = m.len[b]!;
  return n > 0 ? m.books[b]![n - 1]!.tick : null;
}

/** Book levels best first, sizes summed per tick. */
export function levels(m: tredio.Market, side: BookSide, kind: "bids" | "asks", max = 20) {
  const out: Array<{ price: string; size: string; orders: number }> = [];
  let last: { tick: number; size: bigint; orders: number } | null = null;
  const flush = () => last && out.push({ price: tickPrice(last.tick), size: usdc(last.size), orders: last.orders });
  for (const o of bookOrders(m, side, kind)) {
    if (last && last.tick === o.tick) {
      last.size += o.size;
      last.orders++;
    } else {
      flush();
      last = { tick: o.tick, size: o.size, orders: 1 };
    }
  }
  flush();
  return out.slice(0, max);
}

/** The band a session key's orders may fill inside now, or why it may not trade at all. */
export function sessionBand(r: tredio.Registry, s: tredio.Series, now: number, fair: FairParamsWad = DEFAULT_FAIR_PARAMS_WAD) {
  const slot = r.slots[s.slot];
  if (!slot || slot.number !== s.trendNumber || slot.status === 0) return { tradable: false, reason: "the trend is no longer in its registry slot", fairUp: null, fairDown: null, up: null, down: null };
  if (s.outcome !== 0 || now >= Number(s.expiry)) return { tradable: false, reason: "the series is past its expiry or settled", fairUp: null, fairDown: null, up: null, down: null };
  const fresh = now - Number(slot.updatedAt) <= Number(r.params.stalenessLimit);
  const fairUp = fairUpUsdc(slot.index, s.openingIndex, BigInt(Math.max(0, Number(s.expiry) - now)), fair);
  const fairDown = 1_000_000n - fairUp;
  const band = (fair: bigint) => ({ fair: usdc(fair), maxBuyPrice: tickPrice(anchoredBuyTick(fair)), minSellPrice: tickPrice(anchoredSellTick(fair)) });
  const reason = slot.status === 3 ? "the trend is retired" : !fresh ? `the index is stale (last observed ${now - Number(slot.updatedAt)} s ago, limit ${Number(r.params.stalenessLimit)} s), so session orders are refused until the next report` : null;
  return { tradable: reason === null, reason, fairUp, fairDown, up: band(fairUp), down: band(fairDown) };
}

export function sessionJson(s: tredio.Session, now: number) {
  const today = Math.floor(now / 86_400);
  const spent = Number(s.day) === today ? s.spent : 0n;
  return {
    key: s.key,
    expires: Number(s.expires),
    expired: now > Number(s.expires),
    allowed: SESSION_ACTIONS.filter((_, i) => (s.allowed & (1 << i)) !== 0),
    dailyCapUsdc: usdc(s.dailyCap),
    spentTodayUsdc: usdc(spent),
    leftTodayUsdc: usdc(s.dailyCap > spent ? s.dailyCap - spent : 0n),
  };
}

export function accountJson(address: Address, a: tredio.TradingAccount, now: number) {
  return {
    address,
    owner: a.kind === 0 ? { kind: "wallet", wallet: a.wallet } : { kind: "passkey", passkey: hex(a.passkey) },
    label: LABELS[a.label] ?? String(a.label),
    usdc: usdc(a.usdc),
    createdAt: Number(a.createdAt),
    openPerps: a.openPerps,
    sessions: a.sessions.filter((s) => s.key !== NO_ADDRESS).map((s) => sessionJson(s, now)),
  };
}

export function perpPositionJson(address: Address, p: tredio.PerpPosition) {
  return {
    position: address,
    seq: p.seq.toString(),
    trendNumber: p.trendNumber,
    state: PERP_STATES[p.state] ?? String(p.state),
    side: p.isLong ? "long" : "short",
    leverage: p.leverageBps / 10_000,
    marginUsdc: usdc(p.margin),
    entryIndex: p.state === 0 ? null : points(p.entryIndex),
    contracts: fromUnits(p.qty, 18),
    acceptableIndex: points(p.acceptableIndex),
    requestRun: p.requestRun.toString(),
    deadline: Number(p.deadline),
    openedAt: Number(p.openedAt) || null,
  };
}

export function curveJson(c: tredio.Curve) {
  const graduated = c.stage === 2;
  const quote = graduated ? c.poolQuote : c.math.virtualQuote + c.math.reserve;
  const tokens = graduated ? c.poolCoins : 1_000_000_000_000_000n - c.math.sold;
  const price = tokens > 0n ? (quote * 1_000_000n) / tokens : 0n;
  return {
    trendNumber: c.trendNumber,
    stage: CURVE_STAGES[c.stage] ?? String(c.stage),
    mint: c.mint,
    spotPriceUsdc: usdc(price),
    reserveUsdc: usdc(c.math.reserve),
    soldCoins: usdc(c.math.sold),
    floorReserveUsdc: usdc(c.math.floorReserve),
    graduationLiquidityUsdc: usdc(c.math.graduationLiquidity),
    graduationReserveUsdc: "2000",
    pool: graduated ? { quoteUsdc: usdc(c.poolQuote), coins: usdc(c.poolCoins) } : null,
    peakAtCreation: points(c.peakAtCreation),
    createdAt: Number(c.createdAt),
  };
}

export async function curvePda(trendNumber: number): Promise<Address> {
  const [a] = await tredio.findCurvePda({ trendNumber });
  return a;
}
