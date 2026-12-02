import {
  type Address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionEncoder,
  type Instruction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { DEPLOYMENT } from "@/lib/config";
import { failureOf, type ProgramFailure } from "./errors";
import { type AnyEvent, eventsOf } from "./events";
import { rpc } from "./rpc";
import { SponsorError, sponsorTransaction } from "./sponsor";

/**
 * Sending transactions. Every Tredio transaction starts with two compute-budget instructions, so a
 * precompile instruction (an Ed25519 ticket, a secp256r1 passkey signature) that points at an
 * instruction by index counts from `FIRST_INSTRUCTION`.
 *
 * The sponsor (apps/relayer) is the fee payer by default: the transaction names it as fee payer
 * and as the `payer` of any rent, every other signer (the session key, the wallet) signs here, and
 * the sponsor checks, simulates, co-signs and sends it. The same instructions are rebuilt with the
 * wallet paying when the sponsor cannot (down, over its budget) or never pays for it (a program outside
 * its policy), or when the wallet changes what it
 * is asked to sign (some wallets add a priority fee or guard instructions): the sponsor and the
 * other signers signed the original message, so a changed one can only go out as the wallet's own.
 * While the wallet pays (`mayChangeMessage`), it may change the message; the other signers sign what it returns.
 */

/** Index of the first instruction a builder returns (after the compute-unit limit and price). */
export const FIRST_INSTRUCTION = 2;
/** Micro-lamports per compute unit: a modest priority fee, well under the sponsor's limit. */
export const PRIORITY_FEE = 10_000n;

export const SPONSOR = DEPLOYMENT.roles.sponsor;
/** The sponsor as a signer that signs nothing here (the sponsor service adds its signature). */
export const sponsorSigner = (): TransactionSigner => createNoopSigner(SPONSOR);

export interface Sent {
  signature: string;
  slot: number | null;
  logs: string[];
  events: AnyEvent[];
  /** Who paid the fee. */
  paidBy: "sponsor" | "self";
}

/** The transaction reached the chain and failed, or a simulation shows it would. */
export class TxFailed extends Error {
  constructor(
    message: string,
    readonly signature: string | null,
    readonly failure: ProgramFailure | null,
    readonly logs: string[] = [],
  ) {
    super(message);
    this.name = "TxFailed";
  }
}

/** The transaction was sent but did not land before its blockhash expired. */
export class TxExpired extends Error {}

/** A wallet changed the message it was asked to co-sign, so the sponsor's transaction cannot go out. */
export class SignerChangedMessage extends Error {}

/**
 * Signers allowed to change the message right now: `execute` adds a wallet while it pays for the
 * transaction itself, and removes it after. Kept apart from the signer objects, which may be frozen.
 */
export const mayChangeMessage = new WeakSet<object>();

/** Why a transaction went out with the wallet paying instead of the sponsor. */
export type SelfPayReason = "changed" | "sponsor" | "unsponsored";
let selfPayNotice: ((why: SelfPayReason) => void) | null = null;
/** Registers what to tell the person when their wallet pays a fee itself (the app shows one line). */
export function onSelfPay(fn: ((why: SelfPayReason) => void) | null): void {
  selfPayNotice = fn;
}

export interface SendRequest {
  /** The instructions, given who pays rent (the sponsor's noop signer, or the wallet). */
  build(payer: TransactionSigner): Promise<Instruction[]>;
  computeUnits?: number;
  /** A signer that can pay for itself when the sponsor cannot (a wallet with SOL). */
  selfPayer?: TransactionSigner | null;
  /** Skip the sponsor (the user chose to pay, or the sponsor refused this kind of transaction). */
  selfPay?: boolean;
  /**
   * Name the deployment's address lookup table's accounts by index instead of in full, which keeps a
   * large transaction (a passkey sign-up) under Solana's 1,232 bytes with its compute budget.
   */
  lookupTables?: boolean;
  /**
   * Leave out the compute-budget instructions (default limits, no priority fee), which saves about
   * 50 bytes for a transaction near Solana's 1,232-byte limit. Precompile indices then count from 0.
   */
  noBudget?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Tables = Parameters<typeof compressTransactionMessageUsingAddressLookupTables>[1];
let tables: Promise<Tables> | null = null;
/** The deployment's address lookup table and its addresses, read once (the sponsor accepts only this table). */
export function lookupTables(): Promise<Tables> {
  const table = DEPLOYMENT.accounts.lookupTable;
  if (!table) return Promise.resolve({});
  tables ??= rpc
    .getAccountInfo(table, { encoding: "base64", commitment: "confirmed" })
    .send()
    .then(({ value }) => {
      if (!value) return {};
      const bytes = new Uint8Array(getBase64Encoder().encode(value.data[0]));
      const dec = getAddressDecoder();
      // A lookup table's addresses follow its 56-byte header, 32 bytes each.
      const addresses = [];
      for (let at = 56; at + 32 <= bytes.length; at += 32) addresses.push(dec.decode(bytes.subarray(at, at + 32)));
      return { [table]: addresses } as Tables;
    })
    .catch((e) => {
      tables = null;
      throw e;
    });
  return tables;
}
/** The compute-budget instructions every transaction starts with: a unit limit and the priority fee. */
export const budget = (units: number) => [getSetComputeUnitLimitInstruction({ units }), getSetComputeUnitPriceInstruction({ microLamports: PRIORITY_FEE })];

/** Program ids of each instruction, by index, for naming a failure. */
const programsOf = (ixs: Instruction[]) => ixs.map((i) => i.programAddress as string);

async function latest() {
  return (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send()).value;
}

/** Builds, signs and sends one transaction; resolves once it is confirmed, with its logs and events. */
export async function execute(req: SendRequest): Promise<Sent> {
  const units = req.computeUnits ?? 300_000;
  if (!req.selfPay) {
    try {
      return await viaSponsor(req, units);
    } catch (e) {
      // The sponsor could not take it right now, or the wallet changed the message: the wallet pays for itself instead.
      const why: SelfPayReason | null = e instanceof SignerChangedMessage ? "changed" : e instanceof SponsorError && (e.unavailable || e.notSponsored) ? (e.notSponsored ? "unsponsored" : "sponsor") : null;
      if (!why || !req.selfPayer) throw e;
      selfPayNotice?.(why);
    }
  }
  if (!req.selfPayer) throw new Error("This transaction needs the sponsor, which is not available right now. Try again in a little while.");
  const payer = req.selfPayer;
  mayChangeMessage.add(payer);
  try {
    return await selfPaid(req, payer, units);
  } finally {
    mayChangeMessage.delete(payer);
  }
}

async function viaSponsor(req: SendRequest, units: number): Promise<Sent> {
  const ixs = [...(req.noBudget ? [] : budget(units)), ...(await req.build(sponsorSigner()))];
  const bh = await latest();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(SPONSOR, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const signed = await partiallySignTransactionMessageWithSigners(req.lookupTables ? compressTransactionMessageUsingAddressLookupTables(msg, await lookupTables()) : msg);
  const wire = getBase64EncodedWireTransaction(signed);
  let signature: string;
  try {
    signature = (await sponsorTransaction(wire)).signature;
  } catch (e) {
    if (e instanceof SponsorError && e.simulation) {
      const failure = failureOf(e.message.replace(/^the transaction fails: /, ""), e.logs, programsOf(ixs));
      throw new TxFailed(e.message, null, failure, e.logs);
    }
    throw e;
  }
  return { ...(await confirm(signature, bh.lastValidBlockHeight, programsOf(ixs))), paidBy: "sponsor" };
}

async function selfPaid(req: SendRequest, payer: TransactionSigner, units: number): Promise<Sent> {
  const ixs = [...(req.noBudget ? [] : budget(units)), ...(await req.build(payer))];
  const bh = await latest();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const signed = await partiallySignTransactionMessageWithSigners(req.lookupTables ? compressTransactionMessageUsingAddressLookupTables(msg, await lookupTables()) : msg);
  const signature = getSignatureFromTransaction(signed);
  try {
    await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3n }).send();
  } catch (e) {
    const logs = preflightLogs(e);
    const failure = failureOf(preflightErr(e) ?? String((e as Error)?.message ?? e), logs, programsOf(ixs));
    throw new TxFailed((e as Error)?.message ?? "the transaction fails", null, failure, logs);
  }
  return { ...(await confirm(signature, bh.lastValidBlockHeight, programsOf(ixs))), paidBy: "self" };
}

function preflightLogs(e: unknown): string[] {
  const ctx = (e as { context?: { logs?: string[] } })?.context;
  return ctx?.logs ? [...ctx.logs] : [];
}
function preflightErr(e: unknown): unknown {
  return (e as { context?: { err?: unknown } })?.context?.err ?? (e as { cause?: unknown })?.cause ?? null;
}

/** Waits for `signature` to be confirmed (or fail), then reads its logs. */
export async function confirm(signature: string, lastValidBlockHeight: bigint, programs: (string | null)[] = []): Promise<Omit<Sent, "paidBy">> {
  for (let i = 0; ; i++) {
    await sleep(i === 0 ? 400 : 700);
    const { value } = await rpc.getSignatureStatuses([signature as Signature]).send();
    const st = value[0];
    if (st?.err) {
      const logs = await logsOf(signature);
      throw new TxFailed("the transaction failed", signature, failureOf(st.err, logs, programs), logs);
    }
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
      const logs = await logsOf(signature);
      return { signature, slot: Number(st.slot), logs, events: eventsOf(logs) };
    }
    if (i % 4 === 3) {
      const height = await rpc.getBlockHeight({ commitment: "confirmed" }).send();
      if (height > lastValidBlockHeight) throw new TxExpired("The transaction did not land in time, so nothing changed. Try again.");
    }
  }
}

async function logsOf(signature: string): Promise<string[]> {
  for (let i = 0; i < 4; i++) {
    const t = await rpc
      .getTransaction(signature as Signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" })
      .send()
      .catch(() => null);
    if (t?.meta) return [...(t.meta.logMessages ?? [])];
    await sleep(500);
  }
  return [];
}

/** True once the transaction's block is finalized. */
export async function isFinal(signature: string): Promise<boolean> {
  const { value } = await rpc.getSignatureStatuses([signature as Signature]).send();
  return value[0]?.confirmationStatus === "finalized";
}

/** Solana's limit on a transaction's wire size. */
export const MAX_TRANSACTION_BYTES = 1232;

/** The wire size of a transaction carrying `instructions` (as given, no budget added), paid by `feePayer`, with `tables` compressing it when given. */
export function transactionSize(instructions: Instruction[], feePayer: Address = SPONSOR, tables?: Tables): number {
  const built = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 0n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const msg = tables ? compressTransactionMessageUsingAddressLookupTables(built, tables) : built;
  return getTransactionEncoder().encode(compileTransaction(msg)).length;
}

export interface Simulated {
  ok: boolean;
  failure: ProgramFailure | null;
  logs: string[];
  events: AnyEvent[];
  unitsConsumed: number | null;
}

/**
 * Runs instructions without sending them (no signatures checked): quotes and previews read the
 * program's own answer from the events, so a quote is exactly what a trade would do now.
 */
export async function simulate(build: (payer: TransactionSigner) => Promise<Instruction[]>, feePayer: Address = SPONSOR, units = 400_000): Promise<Simulated> {
  const ixs = [...budget(units), ...(await build(createNoopSigner(feePayer)))];
  const bh = await latest();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const wire = getBase64EncodedWireTransaction(compileTransaction(msg));
  const r = await rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send();
  const logs = [...(r.value.logs ?? [])];
  return { ok: !r.value.err, failure: r.value.err ? failureOf(r.value.err, logs, programsOf(ixs)) : null, logs, events: eventsOf(logs), unitsConsumed: r.value.unitsConsumed === undefined ? null : Number(r.value.unitsConsumed) };
}
