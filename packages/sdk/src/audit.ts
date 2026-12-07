// Checking the oracle's work from the chain alone: find the transactions that carried reports and
// listings, and verify every Ed25519 signature in them over the exact bytes the registry received.
// The registry accepts a report only with a threshold of its signers, so this re-checks what the
// program checked, with nothing but public data.
import { ed25519 } from "@noble/curves/ed25519.js";
import { type Address, getAddressDecoder, getAddressEncoder, getBase58Encoder, type Rpc, type Signature, type SolanaRpcApi } from "@solana/kit";
import { FALLBACK_REPORT_EVENT_DISCRIMINATOR } from "./generated/tredio/events";
import { getInitRegistryInstructionDataDecoder, getSetSignersInstructionDataDecoder, INIT_REGISTRY_DISCRIMINATOR, LIST_TREND_DISCRIMINATOR, SET_SIGNERS_DISCRIMINATOR, SUBMIT_REPORT_DISCRIMINATOR } from "./generated/tredio/instructions";
import { TREDIO_PROGRAM_ADDRESS } from "./generated/tredio/programs";

import { ED25519_PROGRAM, SIGNED_OFFSET } from "./signed";
const addrDec = getAddressDecoder();
const addrEnc = getAddressEncoder();
const te = new TextEncoder();

const is = (data: Uint8Array, disc: { readonly [i: number]: number; readonly length: number }) => Array.from({ length: disc.length }, (_, i) => disc[i]).every((x, i) => data[i] === x);

export interface ReportUpdate {
  slot: number;
  number: number;
  /** Index in units (6 decimals). */
  index: bigint;
}

export interface DecodedReport {
  registry: Address;
  runId: bigint;
  observedAt: bigint;
  updates: ReportUpdate[];
}

/** The fields of report bytes (see `reportBytes`); null when they are not a report. */
export function decodeReport(b: Uint8Array): DecodedReport | null {
  const prefix = te.encode("tredio/report/v1");
  if (b.length < prefix.length + 49 || !prefix.every((x, i) => b[i] === x)) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = prefix.length;
  const registry = addrDec.decode(b.slice(at, at + 32));
  at += 32;
  const runId = dv.getBigUint64(at, true);
  const observedAt = dv.getBigInt64(at + 8, true);
  const n = b[at + 16]!;
  at += 17;
  if (b.length !== at + n * 13) return null;
  const updates: ReportUpdate[] = [];
  for (let i = 0; i < n; i++, at += 13) updates.push({ slot: b[at]!, number: dv.getUint32(at + 1, true), index: dv.getBigUint64(at + 5, true) });
  return { registry, runId, observedAt, updates };
}

export interface DecodedListing {
  registry: Address;
  slot: number;
  number: number;
  observedAt: bigint;
  /** The index the trend lists at (6 decimals). */
  index: bigint;
  identifier: string;
}

/** The fields of listing bytes (see `listingBytes`) a check needs; null when they are not a listing. */
export function decodeListing(b: Uint8Array): DecodedListing | null {
  const prefix = te.encode("tredio/listing/v1");
  // Domain, registry, slot, number, observation time, index, asset class, smart money, surfacer, two review hashes, asset, identifier length.
  const fixed = prefix.length + 32 + 1 + 4 + 8 + 8 + 1 + 1 + 32 + 32 + 32 + 16 + 1;
  if (b.length < fixed || !prefix.every((x, i) => b[i] === x)) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const at = prefix.length;
  const idLength = b[fixed - 1]!;
  if (b.length !== fixed + idLength) return null;
  return {
    registry: addrDec.decode(b.slice(at, at + 32)),
    slot: b[at + 32]!,
    number: dv.getUint32(at + 33, true),
    observedAt: dv.getBigInt64(at + 37, true),
    index: dv.getBigUint64(at + 45, true),
    identifier: new TextDecoder().decode(b.slice(fixed)),
  };
}

export interface SignedPayload {
  kind: "report" | "listing";
  /** The exact bytes the registry instruction carried. */
  bytes: Uint8Array;
  /** Signers whose signature verifies over exactly those bytes, in order, each once. */
  signers: Address[];
  /** Signatures that do not verify, or that cover other bytes. */
  invalid: number;
}

/**
 * The report or listing in a transaction, with its signatures checked. `instructions` are the
 * transaction's instructions in order, each with its program and raw data.
 */
export function signedPayloadOf(instructions: Array<{ program: string; data: Uint8Array }>, program: Address = TREDIO_PROGRAM_ADDRESS): SignedPayload | null {
  const at = instructions.findIndex((ix) => ix.program === program && (is(ix.data, SUBMIT_REPORT_DISCRIMINATOR) || is(ix.data, LIST_TREND_DISCRIMINATOR)));
  if (at < 0) return null;
  const target = instructions[at]!.data;
  const kind = is(target, SUBMIT_REPORT_DISCRIMINATOR) ? "report" : "listing";
  const len = new DataView(target.buffer, target.byteOffset, target.byteLength).getUint32(8, true);
  const bytes = target.slice(12, 12 + len);
  const signers: Address[] = [];
  let invalid = 0;
  // As the registry counts them: precompile instructions before the registry instruction, key and
  // signature carried inside the precompile instruction, the message at offset 12 of the registry
  // instruction's data (after the discriminator and the length) and exactly as long as the bytes.
  for (const pre of instructions.slice(0, at).filter((ix) => ix.program === ED25519_PROGRAM)) {
    const dv = new DataView(pre.data.buffer, pre.data.byteOffset, pre.data.byteLength);
    for (let k = 0; k < (pre.data[0] ?? 0); k++) {
      const o = 2 + 14 * k;
      const [sigOff, sigIx, pkOff, pkIx, msgOff, msgSize, msgIx] = [0, 2, 4, 6, 8, 10, 12].map((d) => dv.getUint16(o + d, true)) as [number, number, number, number, number, number, number];
      const from = (ix: number) => (ix === 0xffff ? pre.data : instructions[ix]?.data);
      const sig = from(sigIx)?.slice(sigOff, sigOff + 64);
      const pk = from(pkIx)?.slice(pkOff, pkOff + 32);
      const msg = from(msgIx)?.slice(msgOff, msgOff + msgSize);
      const exact = sigIx === 0xffff && pkIx === 0xffff && msgIx === at && msgOff === SIGNED_OFFSET && msgSize === bytes.length && !!msg && msg.every((x, i) => x === bytes[i]);
      if (!sig || !pk || !msg || !exact || !ed25519.verify(sig, msg, pk)) {
        invalid++;
        continue;
      }
      const who = addrDec.decode(pk);
      if (!signers.includes(who)) signers.push(who);
    }
  }
  return { kind, bytes, signers, invalid };
}

export interface CheckedTx {
  signature: Signature;
  slot: bigint;
  blockTime: number | null;
  feePayer: Address;
  payload: SignedPayload;
  report: DecodedReport | null;
  /** The bytes name this registry, and a report's bytes decode. */
  wellFormed: boolean;
  /** Well formed, and a threshold of distinct members of `signerSet` signed. */
  ok: boolean;
  /**
   * A report the registry accepted without the enclave rule's attested signer (its `FallbackReport`
   * event): the attested signer had signed nothing for the fallback window, and each update was held
   * within the fallback bound of its trend's anchor.
   */
  fallback: boolean;
}

/** Whether a transaction's logs carry the registry's `FallbackReport` event. */
export function hasFallbackReport(logs: readonly string[] | null | undefined): boolean {
  const disc = FALLBACK_REPORT_EVENT_DISCRIMINATOR;
  return (logs ?? []).some((l) => {
    if (!l.startsWith("Program data: ")) return false;
    const b = Uint8Array.from(atob(l.slice(14)), (c) => c.charCodeAt(0));
    return b.length >= 8 && Array.from({ length: 8 }, (_, i) => b[i] === disc[i]).every(Boolean);
  });
}

/** Whether a well-formed payload carries `threshold` distinct members of `signerSet`. */
export const meetsThreshold = (c: Pick<CheckedTx, "wellFormed" | "payload">, signerSet: readonly string[], threshold: number) =>
  c.wellFormed && c.payload.signers.filter((s) => signerSet.includes(s)).length >= threshold;

/** A signer set the registry took on: from `init_registry`, or a later `set_signers` by the admin. */
export interface SignerSetChange {
  signature: Signature;
  slot: bigint;
  blockTime: number | null;
  signers: Address[];
  threshold: number;
}

/** The signer set a transaction's instructions install on `registry`, or null when they install none. */
export function signerSetOf(instructions: Array<{ program: string; accounts: string[]; data: Uint8Array }>, registry: Address, program: Address = TREDIO_PROGRAM_ADDRESS): { signers: Address[]; threshold: number } | null {
  let found: { signers: Address[]; threshold: number } | null = null;
  for (const ix of instructions) {
    // Both instructions take the registry as their second account (config, registry, admin).
    if (ix.program !== program || ix.accounts[1] !== registry) continue;
    if (is(ix.data, SET_SIGNERS_DISCRIMINATOR)) found = getSetSignersInstructionDataDecoder().decode(ix.data);
    else if (is(ix.data, INIT_REGISTRY_DISCRIMINATOR)) found = getInitRegistryInstructionDataDecoder().decode(ix.data);
    else continue;
    found = { signers: [...found.signers], threshold: found.threshold };
  }
  return found;
}

type CompiledIx = { programIdIndex: number; accounts: readonly number[]; data: string };

/**
 * A transaction's instructions in execution order, its own and those other programs made by CPI: the
 * admin is a Squads vault, so a `set_signers` arrives inside the multisig's execute, not at the top.
 */
export function instructionsOf(keys: readonly string[], top: readonly CompiledIx[], inner: ReadonlyArray<{ index: number; instructions: readonly CompiledIx[] }>): Array<{ program: string; accounts: string[]; data: Uint8Array }> {
  const b58 = getBase58Encoder();
  const decode = (ix: CompiledIx) => ({ program: keys[ix.programIdIndex]!, accounts: ix.accounts.map((i) => keys[i]!), data: Uint8Array.from(b58.encode(ix.data)) });
  const out: Array<{ program: string; accounts: string[]; data: Uint8Array }> = [];
  top.forEach((ix, i) => {
    out.push(decode(ix));
    for (const group of inner) if (group.index === i) out.push(...group.instructions.map(decode));
  });
  return out;
}

/** Fetches one transaction; the signer set it installed on `registry`, or null. */
export async function signerChangeIn(rpc: Rpc<SolanaRpcApi>, signature: Signature, registry: Address): Promise<SignerSetChange | null> {
  const tx = await rpc.getTransaction(signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
  if (!tx || tx.meta?.err) return null;
  const loaded = tx.meta?.loadedAddresses;
  const keys = [...(tx.transaction.message.accountKeys as unknown as string[]), ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])] as string[];
  const set = signerSetOf(instructionsOf(keys, tx.transaction.message.instructions as never, (tx.meta?.innerInstructions ?? []) as never), registry);
  return set ? { signature, slot: BigInt(tx.slot), blockTime: tx.blockTime === null ? null : Number(tx.blockTime), ...set } : null;
}

/** One transaction, fetched and checked against the registry and its signer set; null when it carries no report or listing. */
export async function checkTransaction(rpc: Rpc<SolanaRpcApi>, signature: Signature, registry: Address, signerSet: readonly string[], threshold: number): Promise<CheckedTx | null> {
  const tx = await rpc.getTransaction(signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
  if (!tx || tx.meta?.err) return null;
  const keys = tx.transaction.message.accountKeys as unknown as string[];
  const b58 = getBase58Encoder();
  const ixs = tx.transaction.message.instructions.map((ix) => ({ program: keys[ix.programIdIndex]!, data: Uint8Array.from(b58.encode(ix.data)) }));
  const payload = signedPayloadOf(ixs);
  if (!payload) return null;
  const report = payload.kind === "report" ? decodeReport(payload.bytes) : null;
  const reg = Uint8Array.from(addrEnc.encode(registry));
  const prefix = payload.kind === "report" ? 16 : 17;
  const names = payload.bytes.length >= prefix + 32 && reg.every((x, i) => payload.bytes[prefix + i] === x);
  const checked = { signature, slot: BigInt(tx.slot), blockTime: tx.blockTime === null ? null : Number(tx.blockTime), feePayer: keys[0] as Address, payload, report, wellFormed: names && (payload.kind === "listing" || report !== null) };
  return { ...checked, ok: meetsThreshold(checked, signerSet, threshold), fallback: hasFallbackReport(tx.meta?.logMessages as readonly string[] | null | undefined) };
}

/** Signatures of an address, newest first, `pageSize` at a time, until `max` or the start of its history. */
export async function* signaturesOf(rpc: Rpc<SolanaRpcApi>, address: Address, max: number, pageSize = 1000) {
  let before: Signature | undefined;
  let seen = 0;
  while (seen < max) {
    const page = await rpc.getSignaturesForAddress(address, { limit: Math.min(pageSize, max - seen), ...(before ? { before } : {}) }).send();
    for (const s of page) yield s;
    seen += page.length;
    if (page.length < Math.min(pageSize, max - seen + page.length)) return;
    before = page[page.length - 1]!.signature;
  }
}
