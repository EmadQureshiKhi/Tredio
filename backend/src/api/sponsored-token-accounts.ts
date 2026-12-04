import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { Sql } from "../db";
import { isSolanaAddress, verifyMessageSignature } from "./solana-auth";
import type { SignatureLedger } from "./used-signatures";

/**
 * Token accounts the sponsor opened on its rent (apps/relayer/src/token-accounts.ts). A withdrawal's
 * destination token account may be opened by the sponsor beside it, and its owner can close it and
 * keep the rent; so the sponsor opens a given token account at most once for each trading account,
 * ever, and keeps that record here, in Postgres, where a restart of the sponsor does not lose it. The
 * record is per account so nobody can use up another account's opening: a claim is made once the
 * simulation passes, and a transaction that then fails on chain has spent its own account's claim only.
 *
 *   POST /v1/sponsor/token-accounts  { tokenAccount, owner, account, at, nonce, signature }  ->  { first }
 *
 * Only the deployment's sponsor key may claim (its signature over `tokenAccountClaimMessage`, made
 * within the last minute and accepted once); `first` is true only the first time an account claims a
 * token account. Nothing else changes a row, and nothing removes one.
 */

/** How long a claim's signature stays valid (seconds either side of the API's clock). */
export const CLAIM_WINDOW_SEC = 60;

/**
 * What the sponsor signs for a claim. Kept byte for byte with apps/relayer/src/token-accounts.ts. The
 * nonce makes each claim's signature its own (Ed25519 signs the same bytes the same way), so two
 * claims of one token account in the same second are two claims, not a replay.
 */
export const tokenAccountClaimMessage = (c: { cluster: string; tokenAccount: string; owner: string; account: string; at: number; nonce: string }) =>
  `Tredio sponsor opens a token account\n${c.cluster}\n${c.tokenAccount}\n${c.owner}\n${c.account}\n${c.at}\n${c.nonce}`;

/** The ledger on Postgres (`sponsored_token_accounts`, schema 014). */
export class SponsoredTokenAccounts {
  constructor(private readonly sql: Sql) {}

  /** Records the account's opening of the token account: true the first time, false when the sponsor already opened it once for that account. One insert wins a race. */
  async claim(c: { tokenAccount: string; owner: string; account: string }): Promise<boolean> {
    const rows = await this.sql`INSERT INTO sponsored_token_accounts (account, token_account, owner) VALUES (${c.account}, ${c.tokenAccount}, ${c.owner}) ON CONFLICT (account, token_account) DO NOTHING RETURNING token_account`;
    return rows.length > 0;
  }
}

const address = z.string().refine(isSolanaAddress, "a Solana address");
const claimSchema = z.object({ tokenAccount: address, owner: address, account: address, at: z.number().int().positive(), nonce: z.string().regex(/^[0-9a-f]{32}$/), signature: z.string().min(64).max(100) });

export function sponsoredTokenAccountRoutes(o: { ledger: SponsoredTokenAccounts; sponsor: string; cluster: string; used: SignatureLedger; limit?: MiddlewareHandler; now?: () => number }) {
  const app = new Hono();
  const now = () => Math.floor((o.now ?? Date.now)() / 1000);
  if (o.limit) app.use("/v1/sponsor/token-accounts", o.limit);
  app.post("/v1/sponsor/token-accounts", async (c) => {
    const b = claimSchema.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "send { tokenAccount, owner, account, at, nonce, signature }" }, 400);
    const { signature, nonce, ...claim } = b.data;
    if (Math.abs(now() - claim.at) > CLAIM_WINDOW_SEC) return c.json({ error: "the claim is outside its time window" }, 401);
    if (!verifyMessageSignature(o.sponsor, tokenAccountClaimMessage({ ...claim, nonce, cluster: o.cluster }), signature)) return c.json({ error: "bad signature" }, 401);
    // Each signed claim is accepted once, so a claim seen in transit cannot be sent again.
    if (!(await o.used.spend(signature, claim.at + CLAIM_WINDOW_SEC))) return c.json({ error: "signature already used" }, 401);
    return c.json({ first: await o.ledger.claim(claim) });
  });
  return app;
}
