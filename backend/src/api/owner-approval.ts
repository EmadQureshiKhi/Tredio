import { randomBytes } from "node:crypto";
import { approvalMessage, type Cluster, OWNER_ACTIONS, type OwnerApprovalAction, type OwnerApprovalRequest, type OwnerChallenge, ownerApprovalDigest } from "@tredio/sdk";
import { Hono } from "hono";
import { z } from "zod";
import type { Sql } from "../db";
import { verifyPasskeyAssertion } from "./passkey-assertion";
import { type AccountReader, verifyMessageSignature } from "./solana-auth";
import { rateLimit } from "./rate-limit";
import { ChainUnavailableError, type SignedIn, type UserVars } from "./user-auth";

/**
 * Owner approvals: following a leader, enabling an Autopilot rule and linking a caller identity
 * keep acting after the session that asked for them is revoked, so a session token alone cannot
 * make them. The app asks for a nonce, the account's owner signs the action's digest with it (its
 * wallet signs a message, its passkey makes an assertion), and the action's route verifies that
 * against the owner the account names on chain, then spends the nonce. A passkey's assertion is
 * checked by the program's own rules (passkey-assertion.ts): user verified, a `webauthn.get` from the
 * app's origin for exactly this digest, for the relying party the program names.
 */

/** How long the app has between asking for a nonce and sending the approved request. */
export const OWNER_APPROVAL_SEC = 300;
/** Unspent nonces one account may hold at once. */
export const MAX_OPEN_APPROVALS = 20;

/** The approval is missing, malformed, stale, spent, or not the passkey's for this request. */
export class OwnerApprovalError extends Error {}

const approvalSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("wallet"), nonce: z.string().regex(/^[0-9a-f]{64}$/), signature: z.string().min(64).max(100) }),
  z.object({
    kind: z.literal("passkey"),
    nonce: z.string().regex(/^[0-9a-f]{64}$/),
    authenticator_data: z.string().min(40).max(2048),
    client_data_json: z.string().min(1).max(4096),
    signature: z.string().regex(/^[0-9a-f]{128,144}$/),
  }),
]);

/** Reads a trading account's owner: its wallet, or its passkey (33 bytes, hex). */
export type OwnerReader = (account: string) => Promise<{ wallet: string | null; passkey: string | null } | null>;

/** An owner reader over the account reader. */
export const ownerReader =
  (read: AccountReader & { passkeyOf?: (account: string) => Promise<string | null> }): OwnerReader =>
  async (account) => {
    const a = await read(account);
    if (!a) return null;
    return a.kind === 0 ? { wallet: a.wallet, passkey: null } : { wallet: null, passkey: (await read.passkeyOf?.(account)) ?? null };
  };

/** A refusal for a route to send as is. */
export interface Refusal {
  body: { error: string; code?: "owner_approval" };
  status: 403 | 503;
}

export class OwnerApprovals {
  constructor(
    private readonly sql: Sql,
    private readonly owner: OwnerReader,
    private readonly cluster: Cluster,
    /** The WebAuthn relying-party id passkeys sign for. */
    private readonly rpId: string,
    private readonly now: () => number = Date.now,
  ) {}

  private nowSec() {
    return Math.floor(this.now() / 1000);
  }

  /** A single-use nonce for `action` on `account`; null while the account holds too many unspent ones. */
  async issue(account: string, action: OwnerApprovalAction): Promise<OwnerChallenge | null> {
    const nowSec = this.nowSec();
    const owner = account;
    await this.sql`DELETE FROM owner_approvals WHERE expires_at <= ${nowSec}`;
    const open = await this.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM owner_approvals WHERE account = ${owner}`;
    if ((open[0]?.n ?? 0) >= MAX_OPEN_APPROVALS) return null;
    const nonce = randomBytes(32).toString("hex");
    const expiresAt = nowSec + OWNER_APPROVAL_SEC;
    await this.sql`INSERT INTO owner_approvals (nonce, account, action, expires_at) VALUES (${nonce}, ${owner}, ${action}, ${expiresAt})`;
    return { nonce, expiresAt, cluster: this.cluster };
  }

  /**
   * Checks that the account's passkey approved `request` with a nonce issued to this account for
   * this action, then spends the nonce. Throws OwnerApprovalError when refused, and
   * ChainUnavailableError when the owner key cannot be read.
   */
  async verify(account: string, request: OwnerApprovalRequest, approval: unknown): Promise<void> {
    if (approval === undefined || approval === null) throw new OwnerApprovalError("approve this with your wallet or passkey");
    const a = approvalSchema.safeParse(approval);
    if (!a.success) throw new OwnerApprovalError("the approval is malformed");
    const nonce = a.data.nonce;
    const nowSec = this.nowSec();
    const row = (await this.sql<{ account: string; action: string; expires_at: string }[]>`SELECT account, action, expires_at FROM owner_approvals WHERE nonce = ${nonce}`)[0];
    if (!row) throw new OwnerApprovalError("this approval is no longer valid; try again");
    if (Number(row.expires_at) <= nowSec) throw new OwnerApprovalError("this approval expired; try again");
    if (row.account !== account || row.action !== request.action) throw new OwnerApprovalError("the approval does not match this request");
    let owner: { wallet: string | null; passkey: string | null } | null;
    try {
      owner = await this.owner(account);
    } catch (e) {
      throw new ChainUnavailableError(e instanceof Error ? e.message.slice(0, 200) : String(e));
    }
    if (!owner) throw new OwnerApprovalError("this account is not on chain");
    const digest = ownerApprovalDigest({ cluster: this.cluster, account, request, nonce, expiresAt: Number(row.expires_at) });
    const ok =
      a.data.kind === "wallet"
        ? !!owner.wallet && verifyMessageSignature(owner.wallet, approvalMessage(digest), a.data.signature)
        : !!owner.passkey && verifyPasskeyAssertion(Uint8Array.from(Buffer.from(owner.passkey, "hex")), a.data, digest, this.rpId);
    if (!ok) throw new OwnerApprovalError("the approval does not match this request or this account's owner");
    // Spent here, so two requests racing with one approval cannot both pass.
    const spent = await this.sql`DELETE FROM owner_approvals WHERE nonce = ${nonce} AND expires_at > ${nowSec} RETURNING nonce`;
    if (spent.length === 0) throw new OwnerApprovalError("this approval is no longer valid; try again");
  }

  /** `verify` for a route: null when approved, otherwise the refusal to send. */
  async check(account: string, request: OwnerApprovalRequest, approval: unknown): Promise<Refusal | null> {
    try {
      await this.verify(account, request, approval);
      return null;
    } catch (e) {
      if (e instanceof OwnerApprovalError) return { body: { error: e.message, code: "owner_approval" }, status: 403 };
      if (e instanceof ChainUnavailableError) return { body: { error: "could not check the account on chain; try again" }, status: 503 };
      throw e;
    }
  }
}

type Vars = UserVars;

/**
 * POST /owner-approvals: a nonce for the signed-in account's owner to approve one action. Only a
 * key with the account scope asks for one: an account holds a few unspent nonces at once, so a
 * narrower session could otherwise keep the owner from approving anything.
 */
export function ownerApprovalRoutes(approvals: OwnerApprovals, signedIn: SignedIn, now: () => number = Date.now) {
  const app = new Hono<Vars>();
  const perAccount = rateLimit<Vars>(30, 600_000, (c) => `approvals:${c.get("user")}`, now);
  app.post("/owner-approvals", signedIn("account"), perAccount, async (c) => {
    const body = z.object({ action: z.enum(OWNER_ACTIONS) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: `action: one of ${OWNER_ACTIONS.join(", ")}` }, 400);
    const challenge = await approvals.issue(c.get("user"), body.data.action);
    if (!challenge) return c.json({ error: "too many approvals in progress; wait a few minutes" }, 429);
    return c.json(challenge);
  });
  return app;
}
