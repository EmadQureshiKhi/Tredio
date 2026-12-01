import { createHash } from "node:crypto";

/**
 * An AI review as Tredio stores and serves it: the exact request body sent to the provider's
 * chat-completions endpoint and the exact response body received, as UTF-8 text. A listing records
 * the SHA-256 of each on chain, so anyone can fetch the bodies (GET /v1/reviews/<hash>), hash them
 * and compare with the trend's account. That shows what the model was asked and what came back as
 * the backend stored it; it does not prove by itself that the provider produced the answer.
 */
export interface AiReview {
  /** The provider's base URL host, for display (`generativelanguage.googleapis.com`). */
  provider: string;
  model: string;
  /** The request JSON exactly as sent. */
  request: string;
  /** The response body exactly as received. */
  response: string;
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The two hashes a listing records: SHA-256 (hex) of the request body and of the response body. */
export function reviewHashes(r: Pick<AiReview, "request" | "response">): { requestHash: string; responseHash: string } {
  return { requestHash: sha256Hex(r.request), responseHash: sha256Hex(r.response) };
}
