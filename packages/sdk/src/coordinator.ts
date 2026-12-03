// The oracle coordinator signs each request it sends a signer, so a signer can tell the coordinator's
// proposals from anyone else's with nothing secret on its side: it holds only the coordinator's
// public key. The enclave signer works this way, since everything in its environment is published
// in its attestation.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const te = new TextEncoder();
/** How far a request's timestamp may be from the signer's clock, in seconds. */
export const COORDINATOR_SKEW_SEC = 60;

/** The bytes the coordinator signs for a request with `body` sent at `timestamp` (unix seconds). */
export function coordinatorMessage(timestamp: number, body: string): Uint8Array {
  return te.encode(`tredio/signer-request/v1\n${timestamp}\n${bytesToHex(sha256(te.encode(body)))}`);
}

/** Headers carrying the coordinator's signature (base64) and the timestamp it signed. */
export const COORDINATOR_HEADERS = { signature: "x-tredio-coordinator-signature", timestamp: "x-tredio-timestamp" } as const;
