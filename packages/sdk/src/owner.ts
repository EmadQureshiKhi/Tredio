// The challenge a passkey owner signs for an owner request (programs/tredio/src/instructions/account.rs):
// SHA-256("tredio/owner/v1" || program || account || nonce (u64 LE) || borsh(action)).
import { sha256 } from "@noble/hashes/sha2.js";
import { type Address, getAddressEncoder } from "@solana/kit";
import { getOwnerActionEncoder, type OwnerActionArgs } from "./generated/tredio";
import { TREDIO_PROGRAM_ADDRESS } from "./generated/tredio/programs";

const DOMAIN = new TextEncoder().encode("tredio/owner/v1");
const addr = getAddressEncoder();

export function ownerChallenge(account: Address, nonce: bigint, action: OwnerActionArgs, program: Address = TREDIO_PROGRAM_ADDRESS): Uint8Array {
  const body = getOwnerActionEncoder().encode(action);
  const n = new Uint8Array(8);
  new DataView(n.buffer).setBigUint64(0, nonce, true);
  const parts = [DOMAIN, addr.encode(program), addr.encode(account), n, body];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return sha256(out);
}
