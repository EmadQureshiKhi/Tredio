import { AccountRole, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { faucet, pdas, tredio, withRemainingAccounts } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "@/lib/config";
import type { TradeContext } from "@/lib/account/service";
import { COMMITMENT, rpc } from "@/lib/solana/rpc";
import { DIR, type Dir, MAX_FILLS, SIDE, type Side, TIF } from "./math";
import { curveAddress, type SeriesView, usdcAta } from "./reads";

/**
 * Instruction builders for every trade the app makes. Each takes the series or trend it acts on
 * and returns a builder for `useAccount().trade(...)`, which supplies the trading account, the
 * session key that signs and the sponsor that pays rent. Builders are plain functions (no React,
 * no window), so tests and scripts use them too.
 */

export type Build = (ctx: TradeContext) => Promise<Instruction[]>;
const registry = DEPLOYMENT.accounts.registry;

/**
 * Adds `signer` to a permissionless instruction as an extra read-only signer, which the program
 * ignores. The sponsor pays only for transactions someone besides itself signs (so nobody can spend
 * its rent anonymously) and counts them against that key's budget.
 */
export const signedBy = (ix: Instruction, signer: TransactionSigner): Instruction => ({
  ...ix,
  accounts: [...(ix.accounts ?? []), { address: signer.address, role: AccountRole.READONLY_SIGNER, signer } as never],
});

// --- Up/Down series -------------------------------------------------------------------------------

/** Mints `amount` complete sets (1 Up + 1 Down for 1 USDC each). */
export const mintSets = (s: Pick<SeriesView, "id" | "address">, amount: bigint): Build =>
  async ({ account, signer, payer }) => [await tredio.getMintSetsInstructionAsync({ registry, series: s.address, account, position: await pdas.position(account, s.id), signer, payer, amount })];

/** Redeems `amount` complete sets back into USDC (while the series is open). */
export const redeemSets = (s: Pick<SeriesView, "id" | "address">, amount: bigint): Build =>
  async ({ account, signer }) => [tredio.getRedeemSetsInstruction({ series: s.address, account, position: await pdas.position(account, s.id), signer, amount })];

/** Redeems Up and Down after settlement (winners pay 1 USDC, void pays half). */
export const redeemWinnings = (s: Pick<SeriesView, "id" | "address">, up: bigint, down: bigint): Build =>
  async ({ account, signer }) => [tredio.getRedeemWinningsInstruction({ series: s.address, account, position: await pdas.position(account, s.id), signer, up, down })];

/** Closes an empty position after settlement, returning its rent to whoever paid it. */
export const closePosition = (s: Pick<SeriesView, "id" | "address">, rentPayer: Address): Build =>
  async ({ account, signer }) => [signedBy(tredio.getClosePositionInstruction({ series: s.address, position: await pdas.position(account, s.id), rentPayer }), signer)];

export interface OrderSpec {
  side: Side;
  dir: Dir;
  /** Limit in ticks (thousandths of a USDC). */
  tick: number;
  /** Raw tokens, a whole number of lots. */
  size: bigint;
  tif: keyof typeof TIF;
  maxFills?: number;
}

/**
 * Places an order on a series' book: IOC fills what crosses now; post-only rests only if it would
 * not cross; GTC does both. When every maker seat is taken and the account holds none, `takeSeatFrom`
 * names the weakest seat's owner (`Book.weakestSeat`): the order rests by taking that seat if it
 * locks more, and the owner gets back everything the seat held.
 */
export const placeOrder = (s: Pick<SeriesView, "id" | "address" | "market">, o: OrderSpec, takeSeatFrom: Address | null = null): Build =>
  async ({ account, signer, payer }) => {
    if (!s.market) throw new Error("This series has no order book yet.");
    const take = takeSeatFrom && takeSeatFrom !== account ? [{ address: takeSeatFrom, role: AccountRole.WRITABLE }, { address: await pdas.position(takeSeatFrom, s.id), role: AccountRole.WRITABLE }] : [];
    return [
      withRemainingAccounts(await tredio.getPlaceInstructionAsync({
        registry,
        series: s.address,
        market: s.market,
        account,
        position: await pdas.position(account, s.id),
        signer,
        payer,
        side: SIDE[o.side],
        dir: DIR[o.dir],
        tick: o.tick,
        size: o.size,
        tif: TIF[o.tif],
        maxFills: o.maxFills ?? MAX_FILLS,
      }), take),
    ];
  };

/** Cancels a resting order; its locked USDC or tokens return to the position and account. */
export const cancelOrder = (s: Pick<SeriesView, "id" | "address" | "market">, o: { side: Side; dir: Dir; seq: bigint }): Build =>
  async ({ account, signer }) => {
    if (!s.market) throw new Error("This series has no order book.");
    return [tredio.getCancelInstruction({ series: s.address, market: s.market, account, position: await pdas.position(account, s.id), signer, side: SIDE[o.side], dir: DIR[o.dir], seq: o.seq })];
  };

/** Moves what the book holds for the account (filled orders' proceeds) back to the account and position. */
export const collectSeat = (s: Pick<SeriesView, "id" | "address" | "market">): Build =>
  async ({ account, signer, payer }) => {
    if (!s.market) throw new Error("This series has no order book.");
    return [signedBy(tredio.getCollectInstruction({ series: s.address, market: s.market, account, position: await pdas.position(account, s.id), payer }), signer)];
  };

// --- Attention perps ------------------------------------------------------------------------------

/**
 * Requests a perp open. It fills at the next oracle report (or is refunded if none comes within
 * three minutes, or the index passes `acceptableIndex`); `seq` is the account's next position number.
 */
export const requestOpen = (p: { trendNumber: number; slot: number; seq: bigint; isLong: boolean; margin: bigint; leverageBps: number; acceptableIndex: bigint }): Build =>
  async ({ account, signer, payer }) => [
    await tredio.getRequestOpenInstructionAsync({
      registry,
      account,
      position: await pdas.perpPosition(account, p.seq),
      signer,
      payer,
      trendNumber: p.trendNumber,
      slot: p.slot,
      isLong: p.isLong,
      margin: p.margin,
      leverageBps: p.leverageBps,
      acceptableIndex: p.acceptableIndex,
    }),
  ];

/** Requests a close at the next report. */
export const requestClose = (position: Address, acceptableIndex: bigint): Build =>
  async ({ account, signer }) => [await tredio.getRequestCloseInstructionAsync({ registry, account, position, signer, acceptableIndex })];

/** Adds margin to an open position. */
export const addMargin = (position: Address, amount: bigint): Build =>
  async ({ account, signer }) => [await tredio.getAddMarginInstructionAsync({ account, position, signer, amount })];

/** Claims curation rewards for surfacing trends. */
export const claimCuration = (): Build => async ({ account, signer }) => [await tredio.getClaimCurationInstructionAsync({ account, signer })];

// --- Trend coins ----------------------------------------------------------------------------------

async function coinAccounts(account: Address, trendNumber: number) {
  const curve = await curveAddress(trendNumber);
  const trend = await pdas.trend(trendNumber);
  const t = await tredio.fetchMaybeTrend(rpc, trend, COMMITMENT);
  const surfacer = t.exists ? t.data.surfacer : account;
  return { curve, trend, earner: await pdas.earner(surfacer), holding: await pdas.holding(account, trendNumber) };
}

/** Buys coins with `usdcIn` (fee included), receiving at least `minOut`. */
export const buyCoin = (trendNumber: number, usdcIn: bigint, minOut: bigint): Build =>
  async ({ account, signer, payer }) => [await tredio.getBuyCoinInstructionAsync({ registry, ...(await coinAccounts(account, trendNumber)), account, signer, payer, usdcIn, minOut })];

/** Sells `coinsIn` coins, receiving at least `minOut` USDC. */
export const sellCoin = (trendNumber: number, coinsIn: bigint, minOut: bigint): Build =>
  async ({ account, signer, payer }) => [await tredio.getSellCoinInstructionAsync({ registry, ...(await coinAccounts(account, trendNumber)), account, signer, payer, coinsIn, minOut })];

// --- USDC in and out ------------------------------------------------------------------------------

/**
 * Draws test USDC from the faucet to `drawer` (a key that signs: the session key, so no prompt) and
 * deposits it into the trading account in the same transaction.
 */
export async function dripAndDeposit(account: Address, drawer: TransactionSigner, payer: TransactionSigner, amount: bigint): Promise<Instruction[]> {
  return [await faucet.getDripInstructionAsync({ wallet: drawer, payer, amount }), await tredio.getDepositInstructionAsync({ account, source: await usdcAta(drawer.address), depositor: drawer, amount })];
}

/** Deposits USDC the `depositor` holds (a wallet's own, or faucet USDC a key drew earlier). */
export async function deposit(account: Address, depositor: TransactionSigner, amount: bigint): Promise<Instruction[]> {
  return [await tredio.getDepositInstructionAsync({ account, source: await usdcAta(depositor.address), depositor, amount })];
}
