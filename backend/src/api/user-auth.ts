import type { MiddlewareHandler } from "hono";
import { type IsRevoked, issueSession, readSession, tokenHash } from "./admin-auth";
import { type AccountReader, isSolanaAddress, verifyMessageSignature } from "./solana-auth";
import type { SignatureLedger } from "./used-signatures";

/**
 * App sign-in. A Tredio account is a trading account on Solana, owned by a wallet or by a passkey.
 * The app proves control by signing a short message with the account's wallet or with one of its
 * unexpired session keys, both read from the account on chain, so signing in needs no wallet
 * prompt once a session exists. The answer is a bearer token naming the key that signed, never
 * longer-lived than that session, and every request checks again (cached briefly) that the key is
 * still active, so revoking the session on chain ends the token too. A signed sign-in works once:
 * sent again within its window, it is refused (used-signatures.ts).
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

/** Which keys may act for an account in the API, checked on chain. */
export class AccountKeys {
  private readonly checked = new Map<string, { at: number; activeUntil: number }>();

  constructor(
    private readonly read: AccountReader,
    /** True for session keys the account granted Autopilot: they belong to the executor. */
    private readonly isGrantKey: (account: string, key: string) => Promise<boolean>,
    /** Where each accepted sign-in's signature is spent, so it cannot sign in twice. */
    private readonly used: SignatureLedger,
    private readonly ttlMs = SIGNER_CHECK_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Until when (unix seconds) `signer` may act for `account`: a sign-in's length for the wallet owner, a session's expiry, or 0. */
  private async activeUntil(account: string, signer: string, nowSec: number): Promise<number> {
    const a = await onChain(this.read(account));
    if (!a) return 0;
    if (a.kind === 0 && a.wallet === signer) return nowSec + USER_SESSION_SEC;
    const s = a.sessions.find((x) => x.key === signer);
    return s && s.expires > nowSec ? s.expires : 0;
  }

  /**
   * Checks a sign-in (or any `message` the key signed), then spends its signature. Returns the
   * account, the signer and when a token for them must expire. Throws SignInError (a replayed
   * signature included), or ChainUnavailableError when the chain cannot be read.
   */
  async verify(body: { account: string; signer: string; issuedAt: number; signature: string }, nowSec: number, message?: string): Promise<{ account: string; signer: string; expiresAt: number }> {
    const { account, signer } = body;
    if (!isSolanaAddress(account) || !isSolanaAddress(signer)) throw new SignInError("bad account or key");
    if (!Number.isInteger(body.issuedAt) || Math.abs(nowSec - body.issuedAt) > SIGN_IN_WINDOW_SEC) throw new SignInError("sign-in expired; check the clock");
    if (!verifyMessageSignature(signer, message ?? signInMessage(account, signer, body.issuedAt), body.signature)) throw new SignInError("bad signature");
    if (await this.isGrantKey(account, signer)) throw new SignInError("Autopilot's session key cannot sign in");
    const until = await this.activeUntil(account, signer, nowSec);
    if (until <= nowSec) throw new SignInError("the key is not this account's wallet or an active session key");
    // Spent last, once everything else holds: a sign-in refused for another reason can be sent again.
    if (!(await this.used.spend(body.signature, body.issuedAt + SIGN_IN_WINDOW_SEC))) throw new SignInError("this sign-in was already used; sign a new one");
    this.remember(account, signer, until);
    return { account, signer, expiresAt: Math.min(nowSec + USER_SESSION_SEC, until) };
  }

  /** Whether `signer` may still act for `account`; answers are cached for `ttlMs`. */
  async stillActive(account: string, signer: string): Promise<boolean> {
    const key = `${account}:${signer}`;
    const t = this.now();
    const hit = this.checked.get(key);
    if (hit && t - hit.at < this.ttlMs) return hit.activeUntil * 1000 > t;
    const until = await this.activeUntil(account, signer, Math.floor(t / 1000));
    this.remember(account, signer, until);
    return until * 1000 > t;
  }

  private remember(account: string, signer: string, activeUntil: number): void {
    const t = this.now();
    if (this.checked.size > 10_000) for (const [k, v] of this.checked) if (t - v.at >= this.ttlMs) this.checked.delete(k);
    this.checked.set(`${account}:${signer}`, { at: t, activeUntil });
  }
}

export const issueUserToken = (secret: string, account: string, signer: string, expiresAt: number) => issueSession(secret, account, expiresAt, "user", signer);

/** The account and signing key of a genuine, unexpired user token; null for tokens without a signer. */
export function readUserToken(secret: string, token: string, nowSec: number): { account: string; signer: string; expiresAt: number } | null {
  const s = readSession(secret, token, nowSec, "user");
  return s?.signer ? { account: s.address, signer: s.signer, expiresAt: s.expiresAt } : null;
}

/** Requires `Authorization: Bearer <user token>` whose signing key is still active, and exposes the account as `user`. */
export function userAuth(secret: string, isRevoked: IsRevoked, keys: Pick<AccountKeys, "stillActive">, now: () => number = Date.now): MiddlewareHandler<{ Variables: { user: string; token: string } }> {
  return async (c, next) => {
    const token = (c.req.header("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1];
    const session = token ? readUserToken(secret, token, Math.floor(now() / 1000)) : null;
    if (!token || !session || (await isRevoked(tokenHash(token)))) return c.json({ error: "sign in first" }, 401);
    let active: boolean;
    try {
      active = await keys.stillActive(session.account, session.signer);
    } catch (e) {
      if (e instanceof ChainUnavailableError) return c.json({ error: "could not check your session on chain; try again" }, 503);
      throw e;
    }
    if (!active) return c.json({ error: "the key that signed in is no longer active; sign in again" }, 401);
    c.set("user", session.account);
    c.set("token", token);
    await next();
  };
}
