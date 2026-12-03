/**
 * Signatures behind the API's proofs. A wallet or a session key signs a UTF-8 message with its
 * Ed25519 key (a wallet's `signMessage`); the public key is the Solana address itself, so a proof
 * needs no chain read. Whether a key may act for a trading account is read from the account on
 * chain: its wallet owner, or one of its unexpired session keys.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { type Address, getAddressEncoder, isAddress } from "@solana/kit";

export const isSolanaAddress = (a: string): a is Address => typeof a === "string" && isAddress(a);

/** The 64 bytes of a signature given in base64 or base58, or null when it is neither. */
export function signatureBytes(signature: string): Uint8Array | null {
  try {
    const sig = /^[A-Za-z0-9+/]{86}==$/.test(signature) ? Uint8Array.from(Buffer.from(signature, "base64")) : base58Decode(signature);
    return sig.length === 64 ? sig : null;
  } catch {
    return null;
  }
}

/** Verifies `signature` (base64 or base58, 64 bytes) by `signer` (an address) over `message`. */
export function verifyMessageSignature(signer: string, message: string, signature: string): boolean {
  if (!isSolanaAddress(signer)) return false;
  const sig = signatureBytes(signature);
  if (!sig) return false;
  try {
    return ed25519.verify(sig, new TextEncoder().encode(message), Uint8Array.from(getAddressEncoder().encode(signer)));
  } catch {
    return false;
  }
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error("not base58");
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n & 255n));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/** What the API needs of a trading account: who owns it and which session keys it holds. */
export interface AccountView {
  /** 0 wallet-owned, 1 passkey-owned. */
  kind: number;
  wallet: string;
  /** 0 a person, 1 the team's house account, 2 the team's bot. */
  label: number;
  sessions: Array<{ key: string; expires: number; dailyCap: bigint; allowed: number }>;
  usdc: bigint;
}

export type AccountReader = (account: string) => Promise<AccountView | null>;
