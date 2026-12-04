import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";

/**
 * A passkey's WebAuthn assertion checked off chain by exactly the rules the program applies on chain
 * (programs/tredio/src/auth.rs `require_passkey` and `check_client_data`), so an owner approval the API
 * accepts is one the program would have accepted as an owner request:
 * - the authenticator data is for the relying party (SHA-256 of `rpId`) and carries the user-present and
 *   user-verified flags (Face ID, a fingerprint or a PIN, not a tap alone);
 * - the clientDataJSON, read byte by byte in the order browsers write it (never parsed as JSON, which would
 *   let a later duplicate key stand in for the first), is a `webauthn.get` for exactly `challenge`, from an
 *   origin whose host is the relying party or its `app.` host (http or https, any port), not from inside a
 *   cross-origin frame;
 * - the passkey signed authenticatorData || SHA-256(clientDataJSON).
 * High-S signatures are accepted (browsers return either; only the program's precompile needs them low).
 */

/** The authenticator data flags an owner request needs: user present (bit 0) and user verified (bit 2). */
export const FLAGS_UP_UV = 0x05;

const enc = new TextEncoder();
const bytesOf = (s: string) => enc.encode(s);
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const startsWith = (data: Uint8Array, prefix: Uint8Array) => data.length >= prefix.length && prefix.every((x, i) => data[i] === x);
const DIGITS = /^[0-9]$/;
const HOST_CHAR = /^[A-Za-z0-9.-]$/;

/** Why an assertion was refused (tests read it; the API answers one message for all). */
export type AssertionRefusal = "authenticator-data" | "relying-party" | "user-verification" | "client-data" | "challenge" | "origin" | "signature";

/** `check_client_data` of the program: null when the client data passes, else why not. */
export function checkClientData(json: Uint8Array, challenge: Uint8Array, rpIdHash: Uint8Array): AssertionRefusal | null {
  const TYPE = bytesOf('{"type":"webauthn.get","challenge":"');
  if (!startsWith(json, TYPE)) return "client-data";
  let rest = json.subarray(TYPE.length);
  const encoded = bytesOf(Buffer.from(challenge).toString("base64url"));
  if (!startsWith(rest, encoded) || rest[encoded.length] !== 0x22) return "challenge";
  rest = rest.subarray(encoded.length + 1);
  const ORIGIN = bytesOf(',"origin":"');
  if (!startsWith(rest, ORIGIN)) return "client-data";
  rest = rest.subarray(ORIGIN.length);
  const end = rest.indexOf(0x22);
  if (end < 0) return "client-data";
  const origin = rest.subarray(0, end);
  const after = rest.subarray(end + 1);
  if (origin.includes(0x5c)) return "origin";
  const CROSS = bytesOf(',"crossOrigin":');
  if (startsWith(after, CROSS)) {
    if (!startsWith(after.subarray(CROSS.length), bytesOf("false"))) return "origin";
  } else if (after[0] !== 0x7d && after[0] !== 0x2c) return "client-data";
  const text = Buffer.from(origin).toString("latin1");
  const authority = text.startsWith("https://") ? text.slice(8) : text.startsWith("http://") ? text.slice(7) : null;
  if (authority === null) return "origin";
  const colon = authority.indexOf(":");
  let host = authority;
  if (colon >= 0) {
    const port = authority.slice(colon + 1);
    if (port.length === 0 || port.length > 5 || ![...port].every((c) => DIGITS.test(c))) return "origin";
    host = authority.slice(0, colon);
  }
  if (host.length === 0 || ![...host].every((c) => HOST_CHAR.test(c))) return "origin";
  const ours = equal(sha256(bytesOf(host)), rpIdHash) || (host.startsWith("app.") && equal(sha256(bytesOf(host.slice(4))), rpIdHash));
  return ours ? null : "origin";
}

/** The whole assertion as `require_passkey` checks it (less the precompile, which `p256.verify` stands in for): null when it passes. */
export function checkPasskeyAssertion(passkey: Uint8Array, a: { authenticator_data: string; client_data_json: string; signature: string }, challenge: Uint8Array, rpId: string): AssertionRefusal | null {
  let auth: Uint8Array;
  let clientJson: Uint8Array;
  let sig: Uint8Array;
  try {
    auth = Uint8Array.from(Buffer.from(a.authenticator_data, "base64url"));
    clientJson = Uint8Array.from(Buffer.from(a.client_data_json, "base64url"));
    sig = Uint8Array.from(Buffer.from(a.signature, "hex"));
  } catch {
    return "authenticator-data";
  }
  // rpIdHash (32) || flags (1) || signCount (4), then any extensions.
  if (auth.length < 37) return "authenticator-data";
  const rpIdHash = sha256(bytesOf(rpId));
  if (!equal(auth.subarray(0, 32), rpIdHash)) return "relying-party";
  if ((auth[32]! & FLAGS_UP_UV) !== FLAGS_UP_UV) return "user-verification";
  const client = checkClientData(clientJson, challenge, rpIdHash);
  if (client) return client;
  const signed = new Uint8Array([...auth, ...sha256(clientJson)]);
  try {
    return p256.verify(sig, sha256(signed), passkey, { prehash: false, lowS: false }) ? null : "signature";
  } catch {
    return "signature";
  }
}

/** Whether `passkey` (33 bytes, compressed) approved `challenge` for `rpId` under the program's rules. */
export const verifyPasskeyAssertion = (passkey: Uint8Array, a: { authenticator_data: string; client_data_json: string; signature: string }, challenge: Uint8Array, rpId: string): boolean =>
  checkPasskeyAssertion(passkey, a, challenge, rpId) === null;
