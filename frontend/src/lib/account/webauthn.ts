import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64UrlDecode, base64UrlEncode, type Bytes, concatBytes, hexEncode, own, randomBytes, utf8 } from "@/lib/solana/encoding";

/**
 * The passkey ceremonies the program needs. A passkey is a WebAuthn P-256 credential (ES256 only,
 * so the secp256r1 precompile can check it); its 33-byte compressed public key owns the trading
 * account (PDA `["acct", sha256(passkey)]`). The program verifies an assertion whose challenge is
 * the owner request's digest: the precompile checks the signature over
 * authenticatorData || SHA-256(clientDataJSON), with S in the low half of the curve order.
 *
 * Every ceremony also asks for the PRF extension with two salts: the first wraps the session key
 * stored on this device, the second derives the private-data keys (caller identity, vault).
 * Authenticators without PRF still work; their private keys simply stay locked.
 */

const ES256 = -7;
const TIMEOUT_MS = 120_000;

const salt = (label: string): Bytes => own(sha256(utf8(label)));
export const PRF_SALTS = { session: salt("tredio.session-store.v1"), private: salt("tredio.private-data.v1") };

export interface PrfOutputs {
  session: Bytes | null;
  private: Bytes | null;
}

/** The user cancelled the prompt or it timed out: nothing was signed. */
export class PasskeyCancelled extends Error {
  constructor() {
    super("The passkey request was cancelled or timed out.");
    this.name = "PasskeyCancelled";
  }
}

export class PasskeyUnsupported extends Error {}

function rethrow(e: unknown): never {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") throw new PasskeyCancelled();
  if (name === "InvalidStateError") throw new Error("This device already holds a Tredio passkey for this site. Sign in with it instead.");
  if (name === "NotSupportedError") throw new PasskeyUnsupported("This device cannot make the kind of passkey Tredio needs (P-256). Try iCloud Keychain, Google Password Manager, 1Password or your phone.");
  if (name === "SecurityError") throw new Error("Passkeys need a secure page on Tredio's own domain.");
  throw e instanceof Error ? e : new Error(String(e));
}

export function supportsPasskeys(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function" && Boolean(navigator.credentials);
}

type PrfResults = { enabled?: boolean; results?: { first?: BufferSource; second?: BufferSource } };

function bytesOf(source: BufferSource | undefined): Bytes | null {
  if (!source) return null;
  return source instanceof ArrayBuffer ? new Uint8Array(source.slice(0)) : own(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
}

function prfOf(credential: PublicKeyCredential): PrfOutputs {
  const prf = (credential.getClientExtensionResults() as { prf?: PrfResults }).prf;
  return { session: bytesOf(prf?.results?.first), private: bytesOf(prf?.results?.second) };
}

const prfInput = () => ({ prf: { eval: { first: PRF_SALTS.session, second: PRF_SALTS.private } } }) as AuthenticationExtensionsClientInputs;

/** The 33-byte compressed P-256 key of an uncompressed SPKI public key. */
export function compressedKeyFromSpki(spki: Uint8Array): Bytes {
  if (spki.length < 65) throw new Error("The passkey did not report a P-256 public key.");
  return own(p256.Point.fromBytes(spki.slice(spki.length - 65)).toBytes(true));
}

export interface CreatedPasskey {
  credentialId: string;
  /** The compressed public key (33 bytes). */
  passkey: Bytes;
  prf: PrfOutputs;
}

/** Creates a passkey for Tredio (one prompt). */
export async function createPasskey(rp: { id: string; name: string }, userName: string): Promise<CreatedPasskey> {
  let credential: PublicKeyCredential | null;
  try {
    credential = (await navigator.credentials.create({
      publicKey: {
        rp,
        user: { id: randomBytes(16), name: userName, displayName: userName },
        challenge: randomBytes(32),
        // ES256 only: the program verifies P-256 signatures alone, so an RSA-only authenticator
        // refuses here instead of making a passkey the account could never use.
        pubKeyCredParams: [{ type: "public-key", alg: ES256 }],
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        attestation: "none",
        timeout: TIMEOUT_MS,
        extensions: prfInput(),
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    rethrow(e);
  }
  if (!credential) throw new PasskeyCancelled();
  const response = credential.response as AuthenticatorAttestationResponse;
  const spki = response.getPublicKey?.();
  if (!spki) throw new PasskeyUnsupported("This browser does not report the passkey's public key. Update it, or use another browser.");
  return { credentialId: base64UrlEncode(new Uint8Array(credential.rawId)), passkey: compressedKeyFromSpki(new Uint8Array(spki)), prf: prfOf(credential) };
}

const N = p256.Point.CURVE().n;

/** A DER signature as 64-byte r || s with s in the lower half of the order (the precompile accepts only low-S). */
export function compactLowS(der: Uint8Array): Bytes {
  const sig = p256.Signature.fromBytes(der, "der");
  const s = sig.s > N / 2n ? N - sig.s : sig.s;
  return own(new p256.Signature(sig.r, s).toBytes("compact"));
}

export interface Assertion {
  credentialId: string;
  authenticatorData: Bytes;
  clientDataJson: Bytes;
  /** r || s, low-S. */
  signature: Bytes;
  prf: PrfOutputs;
  /** What the signature covers and the signature itself, to find which public key made it. */
  signed: { hash: Uint8Array; der: Uint8Array };
}

/**
 * One prompt: the passkey signs `challenge`. With `credentialId` only that passkey is offered;
 * without it the device lets the user pick any of their Tredio passkeys.
 */
export async function assert(rpId: string, challenge: Uint8Array, credentialId?: string | null): Promise<Assertion> {
  let credential: PublicKeyCredential | null;
  try {
    credential = (await navigator.credentials.get({
      publicKey: {
        rpId,
        challenge: own(challenge),
        allowCredentials: credentialId ? [{ type: "public-key", id: base64UrlDecode(credentialId) }] : [],
        userVerification: "required",
        timeout: TIMEOUT_MS,
        extensions: prfInput(),
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    rethrow(e);
  }
  if (!credential) throw new PasskeyCancelled();
  const r = credential.response as AuthenticatorAssertionResponse;
  const authenticatorData = own(new Uint8Array(r.authenticatorData));
  const clientDataJson = own(new Uint8Array(r.clientDataJSON));
  const der = new Uint8Array(r.signature);
  return {
    credentialId: base64UrlEncode(new Uint8Array(credential.rawId)),
    authenticatorData,
    clientDataJson,
    signature: compactLowS(der),
    prf: prfOf(credential),
    signed: { hash: sha256(concatBytes(authenticatorData, sha256(clientDataJson))), der },
  };
}

/**
 * The passkeys that could have made an assertion. WebAuthn reveals a passkey's public key only at
 * creation, so on a new device the key is recovered from a signature: ECDSA gives two candidates
 * (one per recovery bit), and the account that exists on chain for one of them is the passkey's.
 */
export function candidatePasskeys(a: Assertion): Bytes[] {
  const sig = p256.Signature.fromBytes(a.signed.der, "der");
  const out: Bytes[] = [];
  for (const bit of [0, 1]) {
    try {
      out.push(own(sig.addRecoveryBit(bit).recoverPublicKey(a.signed.hash).toBytes(true)));
    } catch {
      // No point for this recovery bit.
    }
  }
  return out;
}

/** The assertion as the API takes an owner approval: base64url fields and a hex signature. */
export const approvalOf = (a: Assertion) => ({ authenticator_data: base64UrlEncode(a.authenticatorData), client_data_json: base64UrlEncode(a.clientDataJson), signature: hexEncode(a.signature) });
