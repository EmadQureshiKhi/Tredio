import type { Address } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { pdas, seatToTake, tredio } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "@/lib/config";
import { fetchAllTolerant, type Maybe } from "@/lib/solana/accounts";
import { COMMITMENT, rpc } from "@/lib/solana/rpc";
import { DIR, levelsOf, type Level, type Resting, SIDE, type Side } from "./math";

/**
 * Reads of the program's accounts, decoded by the generated client. Each read batches what it can
 * into one `getMultipleAccounts`, so the public RPC's per-IP limits hold up under polling.
 */

const NO_KEY = "11111111111111111111111111111111";

// --- Config -----------------------------------------------------------------------------------------

let configCache: { at: number; value: Promise<tredio.Config> } | null = null;
/**
 * The program's config (fees, the extra series window, the sponsor), read at most once a minute.
 * Callers that ask while a read is under way share it, so a page that asks for every trend at once
 * makes one read, not one per trend; a failed read is forgotten so the next caller tries again.
 */
export function readConfig(): Promise<tredio.Config> {
  if (configCache && Date.now() - configCache.at < 60_000) return configCache.value;
  const entry = { at: Date.now(), value: tredio.fetchConfig(rpc, DEPLOYMENT.accounts.config, COMMITMENT).then((c) => c.data) };
  configCache = entry;
  entry.value.catch(() => {
    if (configCache === entry) configCache = null;
  });
  return entry.value;
}

// --- Trading accounts -------------------------------------------------------------------------------

/** Trading accounts in one batch; an account of an older layout reads as missing. */
export const fetchTradingAccounts = (addresses: readonly Address[]): Promise<Maybe<tredio.TradingAccount>[]> => fetchAllTolerant(addresses, tredio.decodeTradingAccount, tredio.getTradingAccountSize());

/** Outcome positions in one batch; a position of an older layout reads as missing. */
export const fetchPositions = (addresses: readonly Address[]): Promise<Maybe<tredio.Position>[]> => fetchAllTolerant(addresses, tredio.decodePosition, tredio.getPositionSize());

/** A trading account, or null when it does not exist. */
export async function readAccount(account: Address): Promise<tredio.TradingAccount | null> {
  const [a] = await fetchTradingAccounts([account]);
  return a?.exists ? a.data : null;
}

/** 0 a person, 1 the team's house liquidity, 2 the team's demo traders. */
export type Label = 0 | 1 | 2;

const labels = new Map<string, Label>();
/** Labels of trading accounts (cached: they change rarely), in one batch read. */
export async function readLabels(accounts: readonly string[]): Promise<Map<string, Label>> {
  const missing = [...new Set(accounts)].filter((a) => a !== NO_KEY && !labels.has(a));
  for (const f of await fetchTradingAccounts(missing as Address[])) labels.set(f.address, (f.exists ? f.data.label : 0) as Label);
  return new Map(accounts.map((a) => [a, labels.get(a) ?? 0]));
}

/** Sessions with a key, active or not. */
export function sessionsOf(a: tredio.TradingAccount) {
  return a.sessions.filter((s) => s.key !== NO_KEY).map((s) => ({ key: s.key as string, expires: Number(s.expires), allowed: s.allowed, dailyCap: s.dailyCap, spent: s.spent, day: Number(s.day) }));
}

// --- Series -----------------------------------------------------------------------------------------

export type Outcome = "open" | "up" | "down" | "void";
const OUTCOMES: Record<number, Outcome> = { 0: "open", 1: "up", 2: "down", 3: "void" };

export interface SeriesView {
  id: bigint;
  address: Address;
  trendNumber: number;
  slot: number;
  window: number;
  number: number;
  openedAt: number;
  expiry: number;
  /** Raw index units (6 decimals). */
  openingIndex: bigint;
  settlementIndex: bigint;
  outcome: Outcome;
  market: Address | null;
  upMint: Address;
  downMint: Address;
  upSupply: bigint;
  downSupply: bigint;
}

function seriesView(address: Address, s: tredio.Series): SeriesView {
  return {
    id: s.id,
    address,
    trendNumber: s.trendNumber,
    slot: s.slot,
    window: Number(s.window),
    number: s.number,
    openedAt: Number(s.openedAt),
    expiry: Number(s.expiry),
    openingIndex: s.openingIndex,
    settlementIndex: s.settlementIndex,
    outcome: OUTCOMES[s.outcome] ?? "open",
    market: s.market === NO_KEY ? null : s.market,
    upMint: s.upMint,
    downMint: s.downMint,
    upSupply: s.upSupply,
    downSupply: s.downSupply,
  };
}

/** The windows series run on: the config's short test window when set (devnet drills), 24 hours and 7 days. */
export async function seriesWindows(): Promise<number[]> {
  const c = await readConfig();
  return [...(c.testWindow > 0n ? [Number(c.testWindow)] : []), 86_400, 604_800];
}

/** The newest series of each window of a trend (each window's head names its latest), shortest window first. */
export async function readTrendSeries(trendNumber: number): Promise<SeriesView[]> {
  return (await readSeriesOfTrends([trendNumber])).get(trendNumber) ?? [];
}

/**
 * The newest series of each window of every trend named, keyed by trend number (each list shortest
 * window first), in two batch reads of up to 100 accounts each: every trend's window heads, then the
 * series they name. A page that shows every trend makes the same few calls however many are listed.
 */
export async function readSeriesOfTrends(trendNumbers: readonly number[]): Promise<Map<number, SeriesView[]>> {
  const numbers = [...new Set(trendNumbers)];
  const out = new Map<number, SeriesView[]>(numbers.map((n) => [n, []]));
  if (numbers.length === 0) return out;
  const windows = await seriesWindows();
  const keys = numbers.flatMap((n) => windows.map((w) => ({ n, w })));
  const heads = await fetchAllTolerant(await Promise.all(keys.map((k) => pdas.head(k.n, k.w))), tredio.decodeSeriesHead, tredio.getSeriesHeadSize());
  const latest = keys.flatMap((k, i) => {
    const h = heads[i];
    return h?.exists ? [{ n: k.n, id: h.data.latest }] : [];
  });
  if (latest.length === 0) return out;
  const addresses = await Promise.all(latest.map((l) => pdas.series(l.id)));
  const found = await fetchAllTolerant(addresses, tredio.decodeSeries, tredio.getSeriesSize());
  found.forEach((f, i) => {
    if (f.exists) out.get(latest[i]!.n)!.push(seriesView(addresses[i]!, f.data));
  });
  return out;
}

/** Series by id (portfolio rows), in one batch. */
export async function readSeriesByIds(ids: readonly bigint[]): Promise<Map<string, SeriesView>> {
  const unique = [...new Set(ids.map(String))].map(BigInt);
  const addresses = await Promise.all(unique.map((id) => pdas.series(id)));
  const out = new Map<string, SeriesView>();
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const found = await tredio.fetchAllMaybeSeries(rpc, chunk, COMMITMENT);
    found.forEach((f, k) => {
      if (f.exists) out.set(String(f.data.id), seriesView(chunk[k]!, f.data));
    });
  }
  return out;
}

// --- The book ---------------------------------------------------------------------------------------

export interface BookOrder extends Resting {
  seq: bigint;
  /** The trading account that rests it. */
  owner: string;
}

export interface Book {
  /** Each side's bids (best, highest, first) and asks (best, lowest, first). */
  orders: Record<Side, { bids: BookOrder[]; asks: BookOrder[] }>;
  levels: Record<Side, { bids: Level[]; asks: Level[] }>;
  /** The last traded tick of each side, or null. */
  lastTick: Record<Side, number | null>;
  volumeUsdc: bigint;
  trades: bigint;
  /** Seats: balances the book holds for an account (filled orders' proceeds, refunds), to collect. */
  seats: Array<{ owner: string; usdc: bigint; up: bigint; down: bigint; orders: number }>;
  /**
   * When every maker seat is taken: the account holding the weakest seat (its resting orders lock
   * the least), which a resting order from an account without a seat takes by locking more.
   */
  weakestSeat: Address | null;
}

/** Books are stored best-last (book.rs): 0 Up bids, 1 Up asks, 2 Down bids, 3 Down asks. */
export function decodeBook(m: tredio.Market): Book {
  const seatOwner = (seat: number) => (m.seats[seat]?.owner as string | undefined) ?? NO_KEY;
  const book = (i: number): BookOrder[] =>
    m.books[i]!.slice(0, m.len[i]!)
      .map((o) => ({ tick: o.tick, size: o.size, seq: o.seq, owner: seatOwner(o.seat) }))
      .reverse();
  const orders = { up: { bids: book(0), asks: book(1) }, down: { bids: book(2), asks: book(3) } };
  return {
    orders,
    levels: { up: { bids: levelsOf(orders.up.bids), asks: levelsOf(orders.up.asks) }, down: { bids: levelsOf(orders.down.bids), asks: levelsOf(orders.down.asks) } },
    lastTick: { up: m.lastTick[0] || null, down: m.lastTick[1] || null },
    volumeUsdc: m.volumeUsdc,
    trades: m.trades,
    seats: m.seats.filter((s) => s.owner !== NO_KEY).map((s) => ({ owner: s.owner as string, usdc: s.usdc, up: s.up, down: s.down, orders: s.orders })),
    weakestSeat: seatToTake(m, NO_KEY as Address)?.owner ?? null,
  };
}

export async function readBook(market: Address): Promise<Book> {
  return decodeBook((await tredio.fetchMarket(rpc, market, COMMITMENT)).data);
}

export interface OwnOrder {
  side: Side;
  dir: "buy" | "sell";
  seq: bigint;
  tick: number;
  size: bigint;
}

/** An account's resting orders in a book. */
export function ownOrders(book: Book, account: string): OwnOrder[] {
  const out: OwnOrder[] = [];
  for (const side of ["up", "down"] as const)
    for (const dir of ["bids", "asks"] as const) for (const o of book.orders[side][dir]) if (o.owner === account) out.push({ side, dir: dir === "bids" ? "buy" : "sell", seq: o.seq, tick: o.tick, size: o.size });
  return out;
}

/** The program's numbers for a side and a direction. */
export const sideNumber = (s: Side) => SIDE[s];
export const dirNumber = (d: "buy" | "sell") => DIR[d];

// --- Positions --------------------------------------------------------------------------------------

/** An account's Up and Down in a series (zero when it holds none). */
export async function readPosition(account: Address, seriesId: bigint): Promise<{ up: bigint; down: bigint; exists: boolean }> {
  const [p] = await fetchPositions([await pdas.position(account, seriesId)]);
  return p?.exists ? { up: p.data.up, down: p.data.down, exists: true } : { up: 0n, down: 0n, exists: false };
}

// --- Perps ------------------------------------------------------------------------------------------

export type PerpState = "pending-open" | "open" | "pending-close";
const PERP_STATES: Record<number, PerpState> = { 0: "pending-open", 1: "open", 2: "pending-close" };

export interface PerpView {
  address: Address;
  seq: bigint;
  trendNumber: number;
  slot: number;
  state: PerpState;
  isLong: boolean;
  leverageBps: number;
  /** Raw index units. */
  entryIndex: bigint;
  acceptableIndex: bigint;
  qty: bigint;
  /** Escrowed for a pending open; net margin once open (USDC raw). */
  margin: bigint;
  entryFunding: bigint;
  openedAt: number;
  deadline: number;
  requestRun: bigint;
}

/**
 * An account's perp requests and open positions. Positions are numbered per account
 * (`["position", account, seq]`), so the last 100 numbers are read in one batch; closed ones no
 * longer exist.
 */
export async function readPerps(account: Address, perpSeq: bigint): Promise<PerpView[]> {
  const from = perpSeq > 100n ? perpSeq - 100n : 0n;
  const seqs: bigint[] = [];
  for (let s = from; s < perpSeq; s++) seqs.push(s);
  if (seqs.length === 0) return [];
  const addresses = await Promise.all(seqs.map((s) => pdas.perpPosition(account, s)));
  const found = await tredio.fetchAllMaybePerpPosition(rpc, addresses, COMMITMENT);
  return found.flatMap((f, i) =>
    f.exists
      ? [
          {
            address: addresses[i]!,
            seq: f.data.seq,
            trendNumber: f.data.trendNumber,
            slot: f.data.slot,
            state: PERP_STATES[f.data.state] ?? "open",
            isLong: f.data.isLong,
            leverageBps: f.data.leverageBps,
            entryIndex: f.data.entryIndex,
            acceptableIndex: f.data.acceptableIndex,
            qty: f.data.qty,
            margin: f.data.margin,
            entryFunding: f.data.entryFunding,
            openedAt: Number(f.data.openedAt),
            deadline: Number(f.data.deadline),
            requestRun: f.data.requestRun,
          },
        ]
      : [],
  );
}

export async function readPerpMarket(trendNumber: number): Promise<tredio.PerpMarket | null> {
  const m = await tredio.fetchMaybePerpMarket(rpc, await pdas.perpMarket(trendNumber), COMMITMENT);
  return m.exists ? m.data : null;
}

export async function readPool(): Promise<tredio.Pool> {
  return (await tredio.fetchPool(rpc, DEPLOYMENT.accounts.pool, COMMITMENT)).data;
}

// --- Trend coins ------------------------------------------------------------------------------------

/** Curve stages (coins.rs): open on the curve, full and ready to graduate, graduated into its pool. */
export const COIN_STAGES: Record<number, "curve" | "graduating" | "pool"> = { 0: "curve", 1: "graduating", 2: "pool" };
/** One billion virtual coins (6 decimals) back every curve (coins.rs `VIRTUAL_TOKENS`). */
const VIRTUAL_TOKENS = 1_000_000_000n * 1_000_000n;

export async function curveAddress(trendNumber: number): Promise<Address> {
  const [a] = await tredio.findCurvePda({ trendNumber });
  return a;
}

export async function readCurve(trendNumber: number): Promise<{ address: Address; data: tredio.Curve } | null> {
  const address = await curveAddress(trendNumber);
  const c = await tredio.fetchMaybeCurve(rpc, address, COMMITMENT);
  return c.exists ? { address, data: c.data } : null;
}

/** USDC per coin: the curve's spot (its quote over its tokens), or the pool's after graduation (both 6 decimals). */
export function coinSpot(c: tredio.Curve): number {
  if (c.stage === 2 && c.poolCoins > 0n) return Number(c.poolQuote) / Number(c.poolCoins);
  const tokens = VIRTUAL_TOKENS - c.math.sold;
  return tokens > 0n ? Number(c.math.virtualQuote + c.math.reserve) / Number(tokens) : 0;
}

/** Coins an account holds of a trend, in the program's ledger (6 decimals). */
export async function readHolding(account: Address, trendNumber: number): Promise<bigint> {
  const h = await tredio.fetchMaybeHolding(rpc, await pdas.holding(account, trendNumber), COMMITMENT);
  return h.exists ? h.data.coins : 0n;
}

/** Curation rewards an account may claim (USDC raw). */
export async function readEarner(account: Address): Promise<{ claimable: bigint; earned: bigint } | null> {
  const e = await tredio.fetchMaybeEarner(rpc, await pdas.earner(account), COMMITMENT);
  return e.exists ? { claimable: e.data.claimable, earned: e.data.earned } : null;
}

// --- Tokens -----------------------------------------------------------------------------------------

/** The USDC token account of a wallet or a key. */
export async function usdcAta(owner: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint: DEPLOYMENT.accounts.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/** A token account's balance (raw), or 0 when it does not exist. */
export async function tokenBalance(ata: Address): Promise<bigint> {
  try {
    return BigInt((await rpc.getTokenAccountBalance(ata, COMMITMENT).send()).value.amount);
  } catch {
    return 0n;
  }
}

/** SOL a wallet holds (lamports). */
export async function solBalance(address: Address): Promise<bigint> {
  return (await rpc.getBalance(address, COMMITMENT).send()).value;
}
