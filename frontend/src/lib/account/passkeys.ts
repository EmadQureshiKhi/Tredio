import { sha256 } from "@noble/hashes/sha2.js";
import { tredio } from "@tredio/sdk/browser";
import { DEPLOYMENT, PASSKEY_RP_ID } from "@/lib/config";
import { hexEncode, utf8 } from "@/lib/solana/encoding";
import { COMMITMENT, rpc } from "@/lib/solana/rpc";
import { supportsPasskeys } from "./webauthn";

/**
 * Whether passkeys work on this page. The program accepts an assertion only for the relying party
 * whose SHA-256 its config holds, and a browser signs for a relying party only on pages under its
 * domain, so passkey accounts are offered only where both hold: this origin sits under
 * `PASSKEY_RP_ID` and the on-chain config names that id. Elsewhere (a local dev server, a preview
 * deploy) the app offers wallets alone and says why.
 */

export type PasskeyCheck = { ok: true } | { ok: false; reason: string };

let cached: Promise<PasskeyCheck> | null = null;

export function underRpId(hostname: string, rpId: string): boolean {
  return hostname === rpId || hostname.endsWith(`.${rpId}`);
}

export function passkeysAvailable(): Promise<PasskeyCheck> {
  cached ??= check().catch((): PasskeyCheck => {
    cached = null;
    return { ok: false, reason: "The passkey setting could not be read from the chain just now." };
  });
  return cached;
}

async function check(): Promise<PasskeyCheck> {
  if (!supportsPasskeys()) return { ok: false, reason: "This browser does not support passkeys." };
  if (!underRpId(window.location.hostname, PASSKEY_RP_ID)) return { ok: false, reason: `Passkey accounts work on ${PASSKEY_RP_ID}, where they were made. Here, connect a wallet.` };
  const config = await tredio.fetchConfig(rpc, DEPLOYMENT.accounts.config, COMMITMENT);
  if (hexEncode(Uint8Array.from(config.data.rpIdHash)) !== hexEncode(sha256(utf8(PASSKEY_RP_ID)))) return { ok: false, reason: "The program expects passkeys for another domain, so they are off here. Connect a wallet." };
  return { ok: true };
}
