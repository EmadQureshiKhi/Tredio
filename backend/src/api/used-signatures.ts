import { createHash } from "node:crypto";
import type { Sql } from "../db";
import { signatureBytes } from "./solana-auth";

/**
 * Signed requests that carry only a timestamp (no nonce the server handed out) are accepted once.
 * A sign-in, an admin request, an identity's vault sign-in or a signed profile is valid for a few
 * minutes after it is made; within that window the same body could be sent again, by anyone who
 * saw it, for a new token or to put back an older value. So the hash of every signature the API
 * accepts is kept in Postgres (one table for every process of the API, kept across restarts) until
 * its window has passed, and a signature already there is refused.
 *
 * The key is the signature's 64 bytes, not its text: the API reads base64 and base58 alike, so one
 * signature written both ways is still one signature. A signature is spent only after every other
 * check has passed, so nothing unverified is stored, and two requests racing with one signature
 * cannot both pass: one insert wins.
 */

/** Where accepted signatures are spent. */
export interface SignatureLedger {
  /**
   * Spends a verified `signature`, accepted until `validUntil` (unix seconds): true the first time,
   * false when it was already spent (a replay).
   */
  spend(signature: string, validUntil: number): Promise<boolean>;
}

/** Expired entries are pruned at most this often, on a spend. */
export const PRUNE_EVERY_SEC = 60;

/** The fingerprint a signature is kept under: SHA-256 of its 64 bytes, hex; null when it is not a signature. */
export function signatureFingerprint(signature: string): string | null {
  const bytes = signatureBytes(signature);
  return bytes ? createHash("sha256").update(bytes).digest("hex") : null;
}

/** The ledger on Postgres (`used_signatures`, schema 011). */
export class UsedSignatures implements SignatureLedger {
  private prunedAt = 0;

  constructor(
    private readonly sql: Sql,
    private readonly now: () => number = Date.now,
  ) {}

  async spend(signature: string, validUntil: number): Promise<boolean> {
    const hash = signatureFingerprint(signature);
    if (!hash) return false;
    const nowSec = Math.floor(this.now() / 1000);
    if (nowSec - this.prunedAt >= PRUNE_EVERY_SEC) {
      this.prunedAt = nowSec;
      await this.prune(nowSec);
    }
    const rows = await this.sql`INSERT INTO used_signatures (signature_hash, expires_at) VALUES (${hash}, ${validUntil}) ON CONFLICT (signature_hash) DO NOTHING RETURNING signature_hash`;
    return rows.length > 0;
  }

  /**
   * Drops entries whose window has passed (by this API's clock, the one the windows are checked
   * against): a signature past its window is refused as expired before it is looked up here.
   */
  async prune(nowSec = Math.floor(this.now() / 1000)): Promise<number> {
    return (await this.sql`DELETE FROM used_signatures WHERE expires_at < ${nowSec}`).count;
  }
}
