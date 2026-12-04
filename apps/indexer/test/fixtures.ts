/**
 * Transactions built the way the cluster returns them: log messages with real event bytes (the
 * SDK's encoders), the compute-budget and signature-verify instructions around them, and noise
 * from other programs, including one that logs a copy of a tredio event.
 */
import { type Address, getAddressDecoder } from "@solana/kit";
import { faucet, TREDIO_FAUCET_PROGRAM_ADDRESS, TREDIO_PROGRAM_ADDRESS, tredio } from "@tredio/sdk";
import type { FaucetEventName, TredioEventName } from "../src/decode";
import type { FollowedProgram } from "../src/deployments";
import type { TxRecord } from "../src/extract";

export const TREDIO = String(TREDIO_PROGRAM_ADDRESS);
export const FAUCET = String(TREDIO_FAUCET_PROGRAM_ADDRESS);
export const PROGRAMS: FollowedProgram[] = [
  { name: "tredio", id: TREDIO },
  { name: "faucet", id: FAUCET },
];
export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
export const ED25519 = "Ed25519SigVerify111111111111111111111111111";
export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SYSTEM = "11111111111111111111111111111111";
/** A program that logs a copy of a tredio event in its own frame. */
export const IMPOSTOR = String(getAddressDecoder().decode(new Uint8Array(32).fill(77)));

/** A deterministic address: 32 bytes of `n`. */
export const addr = (n: number): Address => getAddressDecoder().decode(new Uint8Array(32).fill(n));

type EncodeArgs<NS, N extends string> = `get${N}EventEncoder` extends keyof NS
  ? NS[`get${N}EventEncoder`] extends () => { encode(v: infer A): unknown }
    ? A
    : never
  : never;

const encodeWith = (ns: Record<string, unknown>, name: string, args: unknown) =>
  new Uint8Array((ns[`get${name}EventEncoder`] as () => { encode(v: unknown): Uint8Array })().encode(args));

export function ev<N extends TredioEventName>(name: N, args: EncodeArgs<typeof tredio, N>): Uint8Array {
  return encodeWith(tredio as unknown as Record<string, unknown>, name, args);
}

export function faucetEv<N extends FaucetEventName>(name: N, args: EncodeArgs<typeof faucet, N>): Uint8Array {
  return encodeWith(faucet as unknown as Record<string, unknown>, name, args);
}

export interface Ix {
  /** The Anchor instruction name logged by the program. */
  name: string;
  events: Uint8Array[];
  program?: string;
  /** A precompile before it (no logs of its own). */
  precompile?: boolean;
  /** CPI noise inside the frame: a token transfer and an impostor logging event bytes. */
  noise?: boolean;
}

export interface TxSpec {
  slot: number;
  ixs: Ix[];
  txIndex?: number | null;
  failed?: boolean;
  signature?: string;
  blockTime?: number;
  truncate?: boolean;
}

export const T0 = 1_800_000_000;
export const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** A transaction as the RPC would return it (as a TxRecord). */
export function tx(spec: TxSpec): TxRecord {
  const logs: string[] = [`Program ${COMPUTE_BUDGET} invoke [1]`, `Program ${COMPUTE_BUDGET} success`];
  const top: string[] = [COMPUTE_BUDGET];
  for (const ix of spec.ixs) {
    const p = ix.program ?? TREDIO;
    if (ix.precompile) top.push(ED25519);
    top.push(p);
    logs.push(`Program ${p} invoke [1]`, `Program log: Instruction: ${ix.name}`);
    if (ix.noise) {
      logs.push(`Program ${TOKEN} invoke [2]`, `Program log: Instruction: Transfer`, `Program ${TOKEN} consumed 76 of 190000 compute units`, `Program ${TOKEN} success`);
      logs.push(`Program ${IMPOSTOR} invoke [2]`, `Program data: ${b64(ix.events[0] ?? new Uint8Array(8))}`, `Program ${IMPOSTOR} success`);
    }
    for (const e of ix.events) logs.push(`Program data: ${b64(e)}`);
    logs.push(`Program ${p} consumed 12000 of 200000 compute units`, `Program ${p} success`);
  }
  if (spec.truncate) logs.push("Log truncated");
  const txIndex = spec.txIndex === undefined ? 0 : spec.txIndex;
  return {
    signature: spec.signature ?? `sig-${spec.slot}-${txIndex ?? "x"}`,
    slot: spec.slot,
    blockTime: spec.blockTime ?? T0 + spec.slot,
    txIndex,
    failed: spec.failed ?? false,
    logs: spec.failed ? [...logs.slice(0, -1), `Program ${TREDIO} failed: custom program error: 0x1771`] : logs,
    topLevelPrograms: top,
  };
}

// The scenario's cast.
export const ADMIN = addr(41);
export const SPONSOR = addr(42);
export const TICKET = addr(43);
export const TREASURY = addr(40);
export const SIGNERS = [addr(50), addr(51), addr(52)];
export const HOUSE = addr(1);
export const ALICE = addr(2);
export const BOB = addr(3);
export const ALICE_WALLET = addr(12);
export const HOUSE_WALLET = addr(11);
export const SESSION = addr(20);
export const SESSION_2 = addr(21);
export const MARKET = addr(30);
export const UP_MINT = addr(31);
export const DOWN_MINT = addr(32);
export const COIN_MINT = addr(33);
export const DEST = addr(44);
export const NO_ADDRESS = addr(0);
export const PASSKEY = new Uint8Array([2, ...new Array(32).fill(9)]);

export const M = 1_000_000n;
/** Seconds from T0. */
const t = (s: number) => BigInt(T0 + s);

/** One full product flow, in chain order. */
export function scenario(): TxRecord[] {
  return [
    tx({
      slot: 100,
      ixs: [
        { name: "Initialize", events: [ev("ConfigChanged", { admin: ADMIN, sponsor: SPONSOR, ticketSigner: TICKET, treasury: TREASURY, rpIdHash: new Uint8Array(32).fill(7), paused: 0 })] },
        {
          name: "InitRegistry",
          events: [ev("ParamsChanged", { stalenessLimit: 900, maxMoveBps: 5000, attentionFloor: 5_000_000 }), ev("SignersChanged", { signers: SIGNERS, threshold: 2 })],
        },
      ],
    }),
    // Two accounts in one slot: the RPC lists them out of block order (see follow.test.ts).
    tx({ slot: 101, txIndex: 2, ixs: [{ name: "OpenWalletAccount", noise: true, events: [ev("AccountOpened", { account: ALICE, kind: 0, wallet: ALICE_WALLET, passkey: new Uint8Array(33), rentPayer: SPONSOR, sponsored: true })] }] }),
    tx({
      slot: 101,
      txIndex: 7,
      ixs: [
        { name: "OpenPasskeyAccount", events: [ev("AccountOpened", { account: BOB, kind: 1, wallet: NO_ADDRESS, passkey: PASSKEY, rentPayer: BOB, sponsored: false })] },
        { name: "OpenWalletAccount", events: [ev("AccountOpened", { account: HOUSE, kind: 0, wallet: HOUSE_WALLET, passkey: new Uint8Array(33), rentPayer: HOUSE_WALLET, sponsored: false })] },
        { name: "SetLabel", events: [ev("AccountLabelled", { account: HOUSE, label: 1 })] },
      ],
    }),
    tx({
      slot: 102,
      ixs: [
        { name: "OwnerCall", events: [ev("SessionGranted", { account: ALICE, session: SESSION, expires: t(86_400), allowed: 255, dailyCap: 100n * M })] },
        { name: "Drip", program: FAUCET, events: [faucetEv("Dripped", { wallet: ALICE_WALLET, amount: 1000n * M, drawnToday: 1000n * M })] },
        { name: "Deposit", noise: true, events: [ev("Deposited", { account: ALICE, from: ALICE_WALLET, amount: 500n * M, balance: 500n * M })] },
      ],
    }),
    tx({
      slot: 103,
      ixs: [
        {
          name: "ListTrend",
          precompile: true,
          events: [
            ev("StatusChanged", { number: 1, from: 0, to: 1, at: t(300) }),
            ev("TrendListed", {
              number: 1,
              slot: 0,
              identifier: "topic:openai",
              assetClass: 6,
              index: 40n * M,
              surfacer: ALICE,
              reviewRequestHash: new Uint8Array(32).fill(1),
              reviewResponseHash: new Uint8Array(32).fill(2),
              observedAt: t(300),
              signers: 2,
            }),
          ],
        },
      ],
    }),
    tx({
      slot: 104,
      ixs: [
        {
          name: "SubmitReport",
          precompile: true,
          events: [
            ev("IndexUpdated", { number: 1, slot: 0, index: 60n * M, raw: 80n * M, peak: 60n * M, observedAt: t(600), clamped: true }),
            ev("ItemRejected", { slot: 5, number: 9, reason: 1 }),
            ev("ReportProcessed", { runId: 1, observedAt: t(600), updated: 1, rejected: 1, signers: 3 }),
          ],
        },
      ],
    }),
    tx({
      slot: 105,
      ixs: [
        { name: "OpenSeries", events: [ev("SeriesOpened", { series: 1, trendNumber: 1, window: 900, number: 1, openedAt: t(620), expiry: t(1520), openingIndex: 60n * M, upMint: UP_MINT, downMint: DOWN_MINT })] },
        { name: "InitMarket", events: [ev("MarketListed", { series: 1, market: MARKET })] },
      ],
    }),
    tx({
      slot: 106,
      ixs: [
        { name: "MintSets", events: [ev("SetsMinted", { series: 1, account: HOUSE, amount: 100n * M })] },
        { name: "Place", events: [ev("OrderPlaced", { series: 1, side: 0, dir: 1, seq: 1, owner: HOUSE, tick: 550, size: 40n * M })] },
        { name: "Place", events: [ev("OrderPlaced", { series: 1, side: 1, dir: 0, seq: 2, owner: HOUSE, tick: 400, size: 10n * M })] },
      ],
    }),
    tx({
      slot: 107,
      ixs: [
        { name: "MintSets", events: [ev("SetsMinted", { series: 1, account: ALICE, amount: 20n * M })] },
        // Alice buys 10 Up from the house's ask, then sells 5 Down into its bid.
        { name: "Place", events: [ev("Trade", { series: 1, side: 0, takerDir: 0, makerSeq: 1, maker: HOUSE, taker: ALICE, tick: 550, size: 10n * M, usdc: 5_500_000n, fee: 11_000n })] },
        { name: "Place", events: [ev("Trade", { series: 1, side: 1, takerDir: 1, makerSeq: 2, maker: HOUSE, taker: ALICE, tick: 400, size: 5n * M, usdc: 2n * M, fee: 4_000n })] },
      ],
    }),
    tx({
      slot: 108,
      ixs: [
        // The house's bid crosses its own ask: the ask is cancelled into its seat, the bid rests.
        {
          name: "Place",
          events: [
            ev("OrderCancelled", { series: 1, side: 0, dir: 1, seq: 1, owner: HOUSE, remaining: 30n * M }),
            ev("OrderPlaced", { series: 1, side: 0, dir: 0, seq: 3, owner: HOUSE, tick: 560, size: 5n * M }),
          ],
        },
        { name: "Cancel", events: [ev("OrderCancelled", { series: 1, side: 0, dir: 0, seq: 3, owner: HOUSE, remaining: 5n * M })] },
        { name: "Place", events: [ev("OrderPlaced", { series: 1, side: 0, dir: 1, seq: 4, owner: ALICE, tick: 700, size: 4n * M })] },
        { name: "Cancel", events: [ev("OrderCancelled", { series: 1, side: 0, dir: 1, seq: 4, owner: ALICE, remaining: 4n * M })] },
        { name: "Place", events: [ev("OrderSkipped", { series: 1, owner: ALICE, reason: 1, unfilled: 3n * M })] },
      ],
    }),
    tx({
      slot: 109,
      ixs: [
        { name: "CancelExpired", events: [ev("OrderCancelled", { series: 1, side: 1, dir: 0, seq: 2, owner: HOUSE, remaining: 5n * M })] },
        { name: "Collect", events: [ev("SeatCollected", { series: 1, owner: HOUSE, usdc: 7_500_000n, up: 30n * M, down: 5n * M })] },
        { name: "SweepFees", events: [ev("FeesSwept", { series: 1, amount: 15_000n })] },
      ],
    }),
    tx({ slot: 110, ixs: [{ name: "RedeemSets", events: [ev("SetsRedeemed", { series: 1, account: ALICE, amount: 5n * M })] }] }),
    tx({
      slot: 111,
      ixs: [
        {
          name: "SubmitReport",
          precompile: true,
          events: [
            ev("IndexUpdated", { number: 1, slot: 0, index: 70n * M, raw: 70n * M, peak: 70n * M, observedAt: t(1530), clamped: false }),
            ev("SettlementCaptured", { number: 1, expiry: t(1520), value: 70n * M, missed: false, firstObservation: t(1530) }),
            ev("ReportProcessed", { runId: 2, observedAt: t(1530), updated: 1, rejected: 0, signers: 3 }),
          ],
        },
        { name: "SettleSeries", events: [ev("SeriesSettled", { series: 1, outcome: 1, openingIndex: 60n * M, settlementIndex: 70n * M })] },
      ],
    }),
    tx({
      slot: 112,
      ixs: [
        { name: "RedeemWinnings", events: [ev("WinningsRedeemed", { series: 1, account: ALICE, up: 25n * M, down: 10n * M, payout: 25n * M })] },
        { name: "WithdrawOutcome", events: [ev("OutcomeMoved", { series: 1, account: HOUSE, up: true, toWallet: true, amount: 10n * M })] },
        { name: "CloseMarket", events: [ev("MarketClosed", { series: 1, market: MARKET })] },
      ],
    }),
    tx({
      slot: 113,
      ixs: [
        {
          name: "RequestOpen",
          events: [ev("PerpRequested", { account: ALICE, seq: 0, trendNumber: 1, close: false, isLong: true, margin: 20n * M, leverageBps: 30_000, acceptableIndex: 80n * M, requestRun: 2 })],
        },
        {
          name: "RequestOpen",
          events: [ev("PerpRequested", { account: BOB, seq: 0, trendNumber: 1, close: false, isLong: false, margin: 10n * M, leverageBps: 20_000, acceptableIndex: 60n * M, requestRun: 2 })],
        },
      ],
    }),
    tx({
      slot: 114,
      ixs: [
        {
          name: "ExecutePerp",
          events: [
            ev("FundingAccrued", { trendNumber: 1, cumLong: 0, cumShort: 0, mark: 70n * M, at: t(1600) }),
            ev("CurationAccrued", { trendNumber: 1, surfacer: ALICE, amount: 8_973n }),
            ev("PositionOpened", { account: ALICE, seq: 0, trendNumber: 1, isLong: true, qty: 854_574n * 10n ** 12n, margin: 19_940_179n, entryIndex: 70n * M, fee: 59_821n, fillRun: 3 }),
          ],
        },
        { name: "ExecutePerp", events: [ev("PerpRefunded", { account: BOB, seq: 0, reason: 2, margin: 10n * M })] },
      ],
    }),
    tx({
      slot: 115,
      ixs: [
        {
          name: "RequestClose",
          events: [ev("PerpRequested", { account: ALICE, seq: 0, trendNumber: 1, close: true, isLong: true, margin: 19_940_179n, leverageBps: 30_000, acceptableIndex: 50n * M, requestRun: 3 })],
        },
        { name: "ExecutePerp", events: [ev("PerpRefunded", { account: ALICE, seq: 0, reason: 1, margin: 0 })] },
      ],
    }),
    tx({
      slot: 116,
      ixs: [
        {
          name: "RequestClose",
          events: [ev("PerpRequested", { account: ALICE, seq: 0, trendNumber: 1, close: true, isLong: true, margin: 19_940_179n, leverageBps: 30_000, acceptableIndex: 50n * M, requestRun: 4 })],
        },
        {
          name: "ExecutePerp",
          events: [
            ev("LateCloseFilled", { account: ALICE, seq: 0, requestRun: 4, oldestRun: 5, oldestIndex: 90n * M, latestRun: 9, latestIndex: 95n * M, exitIndex: 90n * M }),
            ev("FundingAccrued", { trendNumber: 1, cumLong: 1_000n, cumShort: -900n, mark: 90n * M, at: t(1700) }),
            ev("SocializedLoss", { account: ALICE, seq: 0, shortfall: 1n * M }),
            ev("CurationAccrued", { trendNumber: 1, surfacer: ALICE, amount: 4_500n }),
            ev("PositionClosed", { account: ALICE, seq: 0, trendNumber: 1, exitIndex: 90n * M, pnl: 5n * M, funding: 100, fee: 30_000n, payout: 23n * M, retired: false }),
          ],
        },
      ],
    }),
    tx({
      slot: 117,
      ixs: [
        {
          name: "RequestOpen",
          events: [ev("PerpRequested", { account: BOB, seq: 1, trendNumber: 1, close: false, isLong: false, margin: 10n * M, leverageBps: 30_000, acceptableIndex: 60n * M, requestRun: 4 })],
        },
        {
          name: "ExecutePerp",
          events: [ev("PositionOpened", { account: BOB, seq: 1, trendNumber: 1, isLong: false, qty: 300n * 10n ** 15n, margin: 9_970_000n, entryIndex: 90n * M, fee: 30_000n, fillRun: 5 })],
        },
        { name: "Liquidate", events: [ev("PositionLiquidated", { account: BOB, seq: 1, liquidator: ALICE, exitIndex: 125n * M, equity: -5_000n, reward: 100_000n })] },
        { name: "DepositPool", events: [ev("PoolDeposit", { from: HOUSE, amount: 1000n * M, cash: 1000n * M })] },
        { name: "ClaimCuration", events: [ev("CurationClaimed", { owner: ALICE, amount: 13_473n })] },
      ],
    }),
    tx({
      slot: 118,
      ixs: [
        { name: "CreateCurve", events: [ev("CurveCreated", { trendNumber: 1, mint: COIN_MINT, virtualQuote: 2000n * M, peakAtCreation: 70n * M })] },
        {
          name: "BuyCoin",
          events: [
            ev("FloorRaised", { trendNumber: 1, virtualQuote: 2200n * M, cost: 0, ratchetBps: 11_000 }),
            ev("CurationAccrued", { trendNumber: 1, surfacer: ALICE, amount: 100_000n }),
            ev("GraduationReady", { trendNumber: 1, reserve: 99n * M }),
            ev("CoinTrade", { trendNumber: 1, account: ALICE, isBuy: true, usdc: 100n * M, coins: 40_000n * M, fee: 1n * M, spotWad: 2_300n * 10n ** 15n, graduated: false }),
          ],
        },
        {
          name: "SellCoin",
          events: [ev("CoinTrade", { trendNumber: 1, account: ALICE, isBuy: false, usdc: 9_900_000n, coins: 4_000n * M, fee: 100_000n, spotWad: 2_290n * 10n ** 15n, graduated: false })],
        },
        { name: "SyncFloor", events: [ev("FloorRaised", { trendNumber: 1, virtualQuote: 2300n * M, cost: 200_000n, ratchetBps: 11_500 }), ev("GraduationReady", { trendNumber: 1, reserve: 89_200_000n })] },
        { name: "Graduate", events: [ev("Graduated", { trendNumber: 1, poolQuote: 100n * M, poolCoins: 1_000_000n * M })] },
        {
          name: "BuyCoin",
          events: [ev("CoinTrade", { trendNumber: 1, account: ALICE, isBuy: true, usdc: 10n * M, coins: 90_000n * M, fee: 30_000n, spotWad: 1_210n * 10n ** 14n, graduated: true })],
        },
        { name: "WithdrawCoins", events: [ev("CoinsMoved", { trendNumber: 1, account: ALICE, toWallet: true, amount: 1_000n * M })] },
      ],
    }),
    tx({
      slot: 119,
      ixs: [
        { name: "OwnerCallPasskey", events: [ev("Withdrawn", { account: ALICE, to: DEST, amount: 50n * M, balance: 300n * M })] },
        { name: "OwnerCall", events: [ev("SessionGranted", { account: ALICE, session: SESSION_2, expires: t(90_000), allowed: 3, dailyCap: 5n * M })] },
        { name: "OwnerCall", events: [ev("SessionRevoked", { account: ALICE, session: SESSION })] },
        { name: "WithdrawFees", events: [ev("FeesWithdrawn", { to: DEST, amount: 1n * M })] },
      ],
    }),
    // A failed transaction: nothing of it counts.
    tx({ slot: 120, failed: true, ixs: [{ name: "MintSets", events: [ev("SetsMinted", { series: 1, account: BOB, amount: 999n * M })] }] }),
    // Bytes no decoder knows, in the program's own frame.
    tx({ slot: 121, ixs: [{ name: "Future", events: [new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9, 1, 2, 3])] }] }),
  ];
}
