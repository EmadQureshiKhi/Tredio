// Bytes the oracle signers sign, and the Ed25519 precompile instructions that carry their
// signatures. The program counts a signature only when its message is the listing or report
// argument of the instruction that follows, in place (offset 12: discriminator and Vec length).
import { type Address, AccountRole, getAddressEncoder, type Instruction } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";

export const ED25519_PROGRAM = "Ed25519SigVerify111111111111111111111111111" as Address;
export const SECP256R1_PROGRAM = "Secp256r1SigVerify1111111111111111111111111" as Address;
export const SIGNED_OFFSET = 12;

const te = new TextEncoder();
const addr = getAddressEncoder();

class Writer {
  private parts: number[] = [];
  bytes(b: Uint8Array | ArrayLike<number>) {
    for (let i = 0; i < b.length; i++) this.parts.push(b[i]!);
    return this;
  }
  u8(v: number) {
    this.parts.push(v & 255);
    return this;
  }
  u16(v: number) {
    return this.u8(v).u8(v >> 8);
  }
  u32(v: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    return this.bytes(b);
  }
  u64(v: bigint) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    return this.bytes(b);
  }
  i64(v: bigint) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, v, true);
    return this.bytes(b);
  }
  done() {
    return Uint8Array.from(this.parts);
  }
}

export interface IndexUpdate {
  slot: number;
  number: number;
  /** Index with 6 decimals (1e6 is one point). */
  index: bigint;
}

/** report = domain | registry | run_id u64 | observed_at i64 | n u8 | n x (slot u8, number u32, index u64) */
export function reportBytes(registry: Address, runId: bigint, observedAt: bigint, updates: IndexUpdate[]): Uint8Array {
  if (updates.length > 255) throw new Error("at most 255 updates per report");
  const w = new Writer().bytes(te.encode("tredio/report/v1")).bytes(addr.encode(registry)).u64(runId).i64(observedAt).u8(updates.length);
  for (const u of updates) w.u8(u.slot).u32(u.number).u64(u.index);
  return w.done();
}

export interface Listing {
  slot: number;
  number: number;
  observedAt: bigint;
  index: bigint;
  /** 0 crypto, 1 equity, 2 commodity, 3 fx, 4 person, 5 politics, 6 topic. */
  assetClass: number;
  smartMoneyConfirmed: boolean;
  surfacer: Address;
  reviewRequestHash: Uint8Array;
  reviewResponseHash: Uint8Array;
  /** Ticker of the asset behind the trend, up to 16 bytes, or empty. */
  asset: string;
  identifier: string;
}

export function listingBytes(registry: Address, l: Listing): Uint8Array {
  const asset = new Uint8Array(16);
  asset.set(te.encode(l.asset).slice(0, 16));
  const id = te.encode(l.identifier);
  if (l.reviewRequestHash.length !== 32 || l.reviewResponseHash.length !== 32) throw new Error("review hashes are 32 bytes");
  return new Writer()
    .bytes(te.encode("tredio/listing/v1"))
    .bytes(addr.encode(registry))
    .u8(l.slot)
    .u32(l.number)
    .i64(l.observedAt)
    .u64(l.index)
    .u8(l.assetClass)
    .u8(l.smartMoneyConfirmed ? 1 : 0)
    .bytes(addr.encode(l.surfacer))
    .bytes(l.reviewRequestHash)
    .bytes(l.reviewResponseHash)
    .bytes(asset)
    .u8(id.length)
    .bytes(id)
    .done();
}

export interface SignerSignature {
  publicKey: Uint8Array;
  signature: Uint8Array;
}

/**
 * One Ed25519 precompile instruction carrying every signature, each over `messageLength` bytes at
 * offset 12 of instruction `messageInstructionIndex` (the listing or report instruction).
 */
export function thresholdSignaturesInstruction(sigs: SignerSignature[], messageInstructionIndex: number, messageLength: number): Instruction {
  const base = 2 + 14 * sigs.length;
  const w = new Writer().u8(sigs.length).u8(0);
  sigs.forEach((_, i) => {
    const pk = base + i * 96;
    w.u16(pk + 32).u16(0xffff).u16(pk).u16(0xffff).u16(SIGNED_OFFSET).u16(messageLength).u16(messageInstructionIndex);
  });
  for (const s of sigs) w.bytes(s.publicKey).bytes(s.signature);
  return { programAddress: ED25519_PROGRAM, accounts: [], data: w.done() };
}

/** Signs `message` with a 32-byte Ed25519 seed. */
export function signEd25519(seed: Uint8Array, message: Uint8Array): SignerSignature {
  return { publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(message, seed) };
}

/** The bytes a backend activation ticket signs for an owner seed (a wallet or SHA-256 of a passkey). */
export function ticketMessage(programId: Address, ownerSeed: Uint8Array, expires: bigint): Uint8Array {
  return new Writer().bytes(te.encode("tredio/activate/v1")).bytes(addr.encode(programId)).bytes(ownerSeed).i64(expires).done();
}

/** An Ed25519 precompile instruction with one signature and its message inline. */
export function inlineSignatureInstruction(sig: SignerSignature, message: Uint8Array): Instruction {
  const header = 16;
  const w = new Writer().u8(1).u8(0).u16(header + 32).u16(0xffff).u16(header).u16(0xffff).u16(header + 96).u16(message.length).u16(0xffff);
  w.bytes(sig.publicKey).bytes(sig.signature).bytes(message);
  return { programAddress: ED25519_PROGRAM, accounts: [], data: w.done() };
}

/**
 * A secp256r1 precompile instruction verifying a passkey's signature over `authLength` bytes at
 * offset 12 of instruction `messageInstructionIndex` (the owner request that follows).
 * `signature` is r || s with S already normalised to the low half of the curve order.
 */
export function passkeyInstruction(passkey33: Uint8Array, signature64: Uint8Array, messageInstructionIndex: number, authLength: number): Instruction {
  const w = new Writer().u8(1).u8(0).u16(16 + 33).u16(0xffff).u16(16).u16(0xffff).u16(SIGNED_OFFSET).u16(authLength).u16(messageInstructionIndex);
  w.bytes(passkey33).bytes(signature64);
  return { programAddress: SECP256R1_PROGRAM, accounts: [], data: w.done() };
}

export { AccountRole };
