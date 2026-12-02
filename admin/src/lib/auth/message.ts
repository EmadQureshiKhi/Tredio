/**
 * The message an admin wallet signs (`solana:signMessage`, its UTF-8 bytes), byte for byte what
 * adminMessage() in backend/src/api/admin-auth.ts rebuilds and verifies. It binds the method, the
 * path with its query string, a unix timestamp, a random nonce and the SHA-256 of the raw body
 * (empty for GET).
 */

export async function adminMessage(method: string, pathWithQuery: string, timestampSec: number, nonce: string, body: string): Promise<string> {
  return `Tredio admin request\n${method.toUpperCase()} ${pathWithQuery}\ntimestamp: ${timestampSec}\nnonce: ${nonce}\nbody: ${await sha256Hex(body)}`;
}

/** A fresh random nonce: 24 bytes as base64url (32 characters), the form the backend accepts. */
export function randomNonce(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Lowercase hex SHA-256 of a UTF-8 string, via WebCrypto (secure origins only: HTTPS or localhost). */
export async function sha256Hex(text: string): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error("Signing in needs a secure origin: serve the panel over HTTPS or from localhost.");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
