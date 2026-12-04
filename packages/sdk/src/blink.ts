/**
 * Trades from a Blink (a Solana Action): one transaction a visitor's wallet signs and pays for, which
 * opens the wallet's Tredio account when it has none, draws test USDC from the faucet when the wallet
 * and the account hold too little (devnet), deposits what the trade needs, and trades. The wallet is
 * the account's owner, so it signs the order itself: no session key and no sponsor are involved.
 *
 * The sponsor never signs a Blink transaction: it pays only for transactions it has seen signed, so
 * nobody can tie up an account's allowance by asking for transactions in its name.
 *
 * Up and Down buy on the series' book with an immediate-or-cancel order capped at a price, sized so the
 * whole order costs at most the amount; whatever does not fill stays in the account. A perp is a
 * request at 2x that fills at the next oracle report (or comes back, as in the app).
 */
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import type { Address, Instruction, TransactionSigner } from "@solana/kit";
import * as faucet from "./generated/faucet";
import * as tredio from "./generated/tredio";
import { pdas } from "./pdas";

export const BLINK_KINDS = ["up", "down", "long", "short"] as const;
export type BlinkKind = (typeof BLINK_KINDS)[number];

/** Raw tokens in a lot: orders size in lots of 0.001 token (book.rs). */
export const BLINK_LOT = 1_000n;
/** A Blink's order may pay this many ticks (thousandths of a USDC) above the best ask, at most. */
export const BLINK_SLIPPAGE_TICKS = 20;
/** The highest tick a Blink pays for Up or Down: 99¢ never buys a sure loss beyond a cent. */
export const BLINK_MAX_TICK = 990;
/** Perps from a Blink: 2x, filling only within 5% of today's index (as the app's default). */
export const BLINK_LEVERAGE_BPS = 20_000;
export const BLINK_PERP_SLIPPAGE_PCT = 5n;
/** The smallest and largest amount a Blink trades, in USDC. */
export const BLINK_MIN_USDC = 1;
export const BLINK_MAX_USDC = 250;
/** Compute for the whole transaction: opening, drawing, depositing and a sweep of the book fit in it. */
export const BLINK_COMPUTE_UNITS = 500_000;
export const BLINK_PRIORITY_MICRO_LAMPORTS = 5_000n;

const SIDE = { up: 0, down: 1 } as const;
const BUY = 0;
const IOC = 2;
const MAX_FILLS = 40;

/** A wallet's USDC token account: its associated token account for the deployment's mint. */
export async function walletUsdcAccount(owner: Address, mint: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/** What the wallet and its account hold now. */
export interface BlinkHoldings {
  /** The wallet's Tredio account, or null when it has none yet. */
  account: { usdc: bigint; perpSeq: bigint } | null;
  /** USDC in the wallet's own token account (raw units, 6 decimals). */
  walletUsdc: bigint;
  /** What the wallet may still draw from the faucet today (raw units); 0 where there is no faucet (#mainnet). */
  faucetLeft: bigint;
}

/** Where the USDC a trade needs comes from: the account first, then the wallet, then the faucet. */
export interface BlinkFunding {
  open: boolean;
  /** Raw USDC to draw from the faucet into the wallet (whole USDC). */
  drip: bigint;
  /** Raw USDC to deposit from the wallet into the account. */
  deposit: bigint;
}

/** The funding for a trade that needs `need` raw USDC in the account, or a reason it cannot be funded. */
export function planBlinkFunding(need: bigint, h: BlinkHoldings): BlinkFunding | { error: string } {
  const inAccount = h.account?.usdc ?? 0n;
  const short = need > inAccount ? need - inAccount : 0n;
  const fromWallet = short < h.walletUsdc ? short : h.walletUsdc;
  const missing = short - fromWallet;
  // The faucet draws whole USDC.
  const drip = missing > 0n ? ((missing + 999_999n) / 1_000_000n) * 1_000_000n : 0n;
  if (drip > h.faucetLeft) {
    return { error: h.faucetLeft === 0n && missing > 0n ? "This wallet and its Tredio account hold too little USDC for this trade." : "This trade needs more test USDC than the faucet gives this wallet today." };
  }
  return { open: h.account === null, drip, deposit: short };
}

/** The tick a Blink buys up to: the best ask plus the slippage, never above BLINK_MAX_TICK; null with no ask. */
export function blinkTick(bestAsk: number | null): number | null {
  if (bestAsk === null || bestAsk <= 0) return null;
  return Math.min(BLINK_MAX_TICK, bestAsk + BLINK_SLIPPAGE_TICKS);
}

/** The order a Blink buys with `amount` raw USDC up to `tick`: whole lots whose cost at the tick is at most the amount. */
export function blinkOrder(amount: bigint, tick: number): { size: bigint; cost: bigint } {
  const lots = amount / BigInt(tick);
  return { size: lots * BLINK_LOT, cost: lots * BigInt(tick) };
}

/** The worst index a perp request accepts: 5% above today's for a long, 5% below for a short (raw index units). */
export function blinkAcceptableIndex(isLong: boolean, index: bigint): bigint {
  return isLong ? (index * (100n + BLINK_PERP_SLIPPAGE_PCT)) / 100n : (index * (100n - BLINK_PERP_SLIPPAGE_PCT)) / 100n;
}

export interface BlinkTradeInput {
  wallet: TransactionSigner;
  registry: Address;
  usdcMint: Address;
  funding: BlinkFunding;
  trade:
    | { kind: "up" | "down"; series: { id: bigint; address: Address; market: Address }; tick: number; size: bigint }
    | { kind: "long" | "short"; trendNumber: number; slot: number; perpSeq: bigint; margin: bigint; acceptableIndex: bigint };
}

/** The instructions of a Blink trade, in order: compute budget, opening, faucet, deposit, the trade. */
export async function blinkInstructions(i: BlinkTradeInput): Promise<Instruction[]> {
  const wallet = i.wallet;
  const account = await pdas.walletAccount(wallet.address);
  const out: Instruction[] = [getSetComputeUnitLimitInstruction({ units: BLINK_COMPUTE_UNITS }), getSetComputeUnitPriceInstruction({ microLamports: BLINK_PRIORITY_MICRO_LAMPORTS })];
  // The wallet pays the account's rent itself, so no activation ticket (ticket_expires is then unused).
  if (i.funding.open) out.push(await tredio.getOpenWalletAccountInstructionAsync({ wallet, payer: wallet, ticketExpires: 0 }));
  if (i.funding.drip > 0n) out.push(await faucet.getDripInstructionAsync({ wallet, payer: wallet, amount: i.funding.drip }));
  if (i.funding.deposit > 0n) {
    const source = await walletUsdcAccount(wallet.address, i.usdcMint);
    out.push(await tredio.getDepositInstructionAsync({ account, source, depositor: wallet, amount: i.funding.deposit }));
  }
  const t = i.trade;
  if ("series" in t) {
    out.push(
      await tredio.getPlaceInstructionAsync({
        registry: i.registry,
        series: t.series.address,
        market: t.series.market,
        account,
        position: await pdas.position(account, t.series.id),
        signer: wallet,
        payer: wallet,
        side: SIDE[t.kind],
        dir: BUY,
        tick: t.tick,
        size: t.size,
        tif: IOC,
        maxFills: MAX_FILLS,
      }),
    );
  } else {
    out.push(
      await tredio.getRequestOpenInstructionAsync({
        registry: i.registry,
        account,
        position: await pdas.perpPosition(account, t.perpSeq),
        signer: wallet,
        payer: wallet,
        trendNumber: t.trendNumber,
        slot: t.slot,
        isLong: t.kind === "long",
        margin: t.margin,
        leverageBps: BLINK_LEVERAGE_BPS,
        acceptableIndex: t.acceptableIndex,
      }),
    );
  }
  return out;
}
