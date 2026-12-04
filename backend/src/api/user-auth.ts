import { ALL_SESSION_ACTIONS, type ApiScope, apiScopes } from "@tredio/sdk";
import type { MiddlewareHandler } from "hono";
import { type IsRevoked, issueSession, readSession, tokenHash } from "./admin-auth";
import { type AccountReader, isSolanaAddress, verifyMessageSignature } from "./solana-auth";
import type { SignatureLedger } from "./used-signatures";

/**
 * App sign-in. A Tredio account is a trading account on Solana, owned by a wallet or by a passkey.
 * The app proves control by signing a short message with the account's wallet or with one of its
 * unexpired session keys, both read from the account on chain, so signing in needs no wallet
 * prompt once a session exists. The answer is a bearer token naming the key that signed and what
 * it was (the wallet owner, or a session key with its action bits), never longer-lived than that
 * session. A signed sign-in works once: sent again within its window, it is refused
 * (used-signatures.ts).
 *
 * Every signed-in route names the scope it needs (`signedIn(scope)`), and every request reads the
 * key on chain again (cached briefly): a revoked or expired session ends its tokens, and a token
 * holds only the scopes both its recorded bits and the session's bits now on chain allow
 * (@tredio/sdk `apiScopes`). The wallet owner, and a session holding every action bit (the app's
 * own device session), hold every scope; a narrower session (an agent's) may read the account's
 * state, and backtest if it may trade perps, but never change settings or act in the account's name.
 * Passkey owners have no sign-in of their own: they act through their device's session, and the
 * actions that outlive a session also need the owner's approval (owner-approval.ts).
 */

export const SIGN_IN_WINDOW_SEC = 300;
export const USER_SESSION_SEC = 12 * 3600;
/** How long an on-chain answer about a key stands before a request reads it again. */
export const SIGNER_CHECK_TTL_MS = 30_000;
export const SIGN_IN_DOMAIN = "tredio.bid";

export function signInMessage(account: string, signer: string, issuedAt: number): string {
  return `Tredio sign-in\ndomain: ${SIGN_IN_DOMAIN}\naccount: ${account}\nkey: ${signer}\nissued: ${issuedAt}`;
}

export class SignInError extends Error {}
/** The chain could not be read; the request may be retried. */
export class ChainUnavailableError extends Error {}

async function onChain<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (e) {
    throw new ChainUnavailableError(e instanceof Error ? e.message.slice(0, 200) : String(e));
  }
}

/** The kind of key that signed in: the account's wallet owner, or one of its session keys. */
export type SignerKind = "wallet" | "session";

/** What a key may do for an account, as the chain says: its kind, its action bits (every bit for the owner) and until when (unix seconds). */
export interface KeyGrant {
  kind: SignerKind;
  allowed: number;
  activeUntil: number;
}

/** Which keys may act for an account in the API, checked on chain. */
export class AccountKeys {
  private readonly checked = new Map<string, { at: number; grant: KeyGrant | null }>();

  constructor(
    private readonly read: AccountReader,
    /** True for session keys the account granted Autopilot: they belong to the executor. */
    private readonly isGrantKey: (account: string, key: string) => Promise<boolean>,
    /** Where each accepted sign-in's signature is spent, so it cannot sign in twice. */
    private readonly used: SignatureLedger,
    private readonly ttlMs = SIGNER_CHECK_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** What `signer` may do for `account` now: the wallet owner for a sign-in's length, a session until its expiry, or null. */
  private async grantOn(account: string, signer: string, nowSec: number): Promise<KeyGrant | null> {
    const a = await onChain(this.read(account));
    if (!a) return null;
    if (a.kind === 0 && a.wallet === signer) return { kind: "wallet", allowed: ALL_SESSION_ACTIONS, activeUntil: nowSec + USER_SESSION_SEC };
    const s = a.sessions.find((x) => x.key === signer);
    return s && s.expires > nowSec ? { kind: "session", allowed: s.allowed, activeUntil: s.expires } : null;
  }

  /**
   * Checks a sign-in (or any `message` the key signed), then spends its signature. Returns the
   * account, the signer, what it is and when a token for it must expire. Throws SignInError (a
   * replayed signature included), or ChainUnavailableError when the chain cannot be read.
   */
  async verify(body: { account: string; signer: string; issuedAt: number; signature: string }, nowSec: number, message?: string): Promise<UserToken> {
    const { account, signer } = body;
    if (!isSolanaAddress(account) || !isSolanaAddress(signer)) throw new SignInError("bad account or key");
    if (!Number.isInteger(body.issuedAt) || Math.abs(nowSec - body.issuedAt) > SIGN_IN_WINDOW_SEC) throw new SignInError("sign-in expired; check the clock");
    if (!verifyMessageSignature(signer, message ?? signInMessage(account, signer, body.issuedAt), body.signature)) throw new SignInError("bad signature");
    if (await this.isGrantKey(account, signer)) throw new SignInError("Autopilot's session key cannot sign in");
    const grant = await this.grantOn(account, signer, nowSec);
    if (!grant) throw new SignInError("the key is not this account's wallet or an active session key");
    // Spent last, once everything else holds: a sign-in refused for another reason can be sent again.
    if (!(await this.used.spend(body.signature, body.issuedAt + SIGN_IN_WINDOW_SEC))) throw new SignInError("this sign-in was already used; sign a new one");
    this.remember(account, signer, grant);
    return { account, signer, kind: grant.kind, allowed: grant.allowed, expiresAt: Math.min(nowSec + USER_SESSION_SEC, grant.activeUntil) };
  }

  /** What `signer` may still do for `account`, or null once it may not act at all; answers are cached for `ttlMs`. */
  async grant(account: string, signer: string): Promise<KeyGrant | null> {
    const key = `${account}:${signer}`;
    const t = this.now();
    const hit = this.checked.get(key);
    const live = (g: KeyGrant | null) => (g && g.activeUntil * 1000 > t ? g : null);
    if (hit && t - hit.at < this.ttlMs) return live(hit.grant);
    const grant = await this.grantOn(account, signer, Math.floor(t / 1000));
    this.remember(account, signer, grant);
    return live(grant);
  }

  /** Whether `signer` may still act for `account` at all. */
  async stillActive(account: string, signer: string): Promise<boolean> {
    return (await this.grant(account, signer)) !== null;
  }

  private remember(account: string, signer: string, grant: KeyGrant | null): void {
    const t = this.now();
    if (this.checked.size > 10_000) for (const [k, v] of this.checked) if (t - v.at >= this.ttlMs) this.checked.delete(k);
    this.checked.set(`${account}:${signer}`, { at: t, grant });
  }
}

/** A signed-in token's account and key, what the key was when it signed in, and when the token expires. */
export interface UserToken {
  account: string;
  signer: string;
  kind: SignerKind;
  allowed: number;
  expiresAt: number;
}

export const issueUserToken = (secret: string, t: UserToken) => issueSession(secret, t.account, t.expiresAt, "user", t.signer, [t.kind, String(t.allowed)]);

/** What a genuine, unexpired user token says; null for a token that does not record what its key was (issued before tokens did). */
export function readUserToken(secret: string, token: string, nowSec: number): UserToken | null {
  const s = readSession(secret, token, nowSec, "user");
  if (!s?.signer) return null;
  const [kind, bits = ""] = s.more;
  const allowed = Number(bits);
  if ((kind !== "wallet" && kind !== "session") || !/^[0-9]{1,10}$/.test(bits) || allowed > ALL_SESSION_ACTIONS) return null;
  return { account: s.address, signer: s.signer, kind, allowed, expiresAt: s.expiresAt };
}

/**
 * The scopes a token holds now: only what both its recorded key and that key's grant on chain
 * allow, so a session narrowed on chain since its sign-in narrows its tokens, and nothing widens them.
 */
export function scopesOf(token: Pick<UserToken, "kind" | "allowed">, grant: KeyGrant): ApiScope[] {
  if (token.kind === "wallet" && grant.kind === "wallet") return apiScopes({ kind: "wallet" });
  return apiScopes({ kind: "session", allowed: token.allowed & grant.allowed });
}

/** Why a key lacks a scope, said to the caller. */
const SCOPE_REFUSALS: Record<ApiScope, string> = {
  read: "this session key may not trade, so it may not read the account's settings",
  perps: "this session key may not place perp orders, so it may not backtest Autopilot rules",
  account: "this session key may not change the account's settings or act in its name: sign in with the account's wallet or the app's own session",
};

/** A signed-in request's account (`user`), its token, the key that signed in (`signer`) and the scopes it holds now. */
export type UserVars = { Variables: { user: string; token: string; signer: string; scopes: ApiScope[] } };
/** The sign-in check for a route, given the scope the route needs (`any`: every signed-in key, as signing out needs). */
export type SignedIn = (scope: ApiScope | "any") => MiddlewareHandler<UserVars>;

/**
 * Requires `Authorization: Bearer <user token>` whose signing key is still active and holds the
 * route's scope, and exposes the account as `user` and the token's scopes as `scopes`. A token
 * whose key is no longer active is refused with 401 (sign in again); a key without the scope with
 * 403 and `code: "scope"`, since signing in again with the same key would not help.
 */
export function userAuth(secret: string, isRevoked: IsRevoked, keys: Pick<AccountKeys, "grant">, now: () => number = Date.now): SignedIn {
  return (scope) => async (c, next) => {
    const token = (c.req.header("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1];
    const session = token ? readUserToken(secret, token, Math.floor(now() / 1000)) : null;
    if (!token || !session || (await isRevoked(tokenHash(token)))) return c.json({ error: "sign in first" }, 401);
    let grant: KeyGrant | null;
    try {
      grant = await keys.grant(session.account, session.signer);
    } catch (e) {
      if (e instanceof ChainUnavailableError) return c.json({ error: "could not check your session on chain; try again" }, 503);
      throw e;
    }
    if (!grant) return c.json({ error: "the key that signed in is no longer active; sign in again" }, 401);
    const scopes = scopesOf(session, grant);
    if (scope !== "any" && !scopes.includes(scope)) return c.json({ error: SCOPE_REFUSALS[scope], code: "scope", needs: scope, scopes }, 403);
    c.set("user", session.account);
    c.set("token", token);
    c.set("signer", session.signer);
    c.set("scopes", scopes);
    await next();
  };
}
