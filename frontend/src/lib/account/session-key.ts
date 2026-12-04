import { type Address, createSignerFromKeyPair, getAddressDecoder, type KeyPairSigner } from "@solana/kit";
import { ALL_SESSION_ACTIONS } from "@tredio/sdk/browser";
import { base64Encode, utf8 } from "@/lib/solana/encoding";

/**
 * Session keys: Ed25519 keys made in WebCrypto with a non-extractable private half, kept in
 * IndexedDB (store.ts) and granted on chain with an expiry, an action allowlist and a daily USDC
 * cap (programs/tredio/src/state.rs). They sign trades and the API sign-in without a prompt.
 */

/** What the app's session may do: every trading action (state.rs `action`). */
export const ACTIONS = {
  MINT_SETS: 0,
  REDEEM: 1,
  PLACE_ORDER: 2,
  CANCEL_ORDER: 3,
  PERP_ORDER: 4,
  SEAT_TRANSFER: 5,
  COIN_TRADE: 6,
  CLAIM: 7,
} as const;
/**
 * Every action bit. The API gives a session holding all of them the account's full scope (rules,
 * follows, alerts, links and the rest); a narrower session only reads there (@tredio/sdk `apiScopes`).
 */
export const ALL_ACTIONS = ALL_SESSION_ACTIONS;
/** A week of trading without prompts (the program allows up to 30 days). */
export const SESSION_DAYS = 7;
/** Gross USDC the session may move out of the account per UTC day. */
export const SESSION_DAILY_CAP = 500_000_000n;

/** True when this browser can make non-extractable Ed25519 keys (every current browser can). */
export async function supportsSessionKeys(): Promise<boolean> {
  try {
    await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    return true;
  } catch {
    return false;
  }
}

export class SessionKeyUnsupported extends Error {
  constructor() {
    super("This browser cannot make the signing key Tredio's sessions need (Ed25519 in WebCrypto). Update it, or use a current Chrome, Safari, Firefox or Edge.");
  }
}

/** A fresh session key pair; the private key never leaves WebCrypto. */
export async function newSessionKeyPair(): Promise<CryptoKeyPair> {
  try {
    return (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
  } catch {
    throw new SessionKeyUnsupported();
  }
}

export async function addressOf(keyPair: CryptoKeyPair): Promise<Address> {
  return getAddressDecoder().decode(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)));
}

export const signerOf = (keyPair: CryptoKeyPair): Promise<KeyPairSigner> => createSignerFromKeyPair(keyPair);

/** Signs a UTF-8 message (the API sign-in); the signature is base64. */
export async function signText(keyPair: CryptoKeyPair, message: string): Promise<string> {
  return base64Encode(new Uint8Array(await crypto.subtle.sign("Ed25519", keyPair.privateKey, utf8(message))));
}
