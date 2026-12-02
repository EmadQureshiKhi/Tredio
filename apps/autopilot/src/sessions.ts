import type { AccountView, SessionView } from "./chain";

/**
 * The on-chain session an Autopilot trade goes through, checked before each send the way the
 * program checks it (`TradingAccount::authorize`): the key must hold a session on the account, the
 * session must not have expired, it must allow the action, and what the trade moves out must fit
 * in what is left of its daily USDC cap. A session that is gone, expired or no longer allows the
 * action ends the grant (the owner grants again); a spent cap only waits for the next UTC day.
 */

/** The program's action bits (`state::action`). */
export const ACTION = { mintSets: 0, redeem: 1, placeOrder: 2, cancelOrder: 3, perpOrder: 4, seatTransfer: 5, coinTrade: 6, claim: 7 } as const;
export type ActionName = keyof typeof ACTION;
/** Seconds of room a session must have left: a transaction takes a few seconds to land. */
export const EXPIRY_MARGIN_SEC = 15;

export type SessionCheck =
  | { ok: true; session: SessionView; capLeft: bigint }
  | { ok: false; end: "revoked" | "expired"; reason: string }
  | { ok: false; end: null; capped: true; until: number; reason: string };

export const utcDay = (sec: number) => Math.floor(sec / 86_400);
export const nextUtcDay = (sec: number) => (utcDay(sec) + 1) * 86_400;
const usdc = (units: bigint) => `${(Number(units) / 1e6).toFixed(2)} USDC`;

/** What is left of a session's daily cap at `nowSec` (the cap resets each UTC day). */
export function capLeft(s: SessionView, nowSec: number): bigint {
  const spent = s.day === utcDay(nowSec) ? s.spent : 0n;
  return s.dailyCap > spent ? s.dailyCap - spent : 0n;
}

export function checkSession(account: AccountView | null, key: string, nowSec: number, need: { action: ActionName; outflow: bigint }): SessionCheck {
  if (!account) return { ok: false, end: "revoked", reason: "the trading account no longer exists" };
  const s = account.sessions.find((x) => x.key === key);
  if (!s) return { ok: false, end: "revoked", reason: "the account no longer holds Autopilot's session: it was revoked" };
  if (nowSec + EXPIRY_MARGIN_SEC > s.expires) return { ok: false, end: "expired", reason: `Autopilot's session on the account expired at ${new Date(s.expires * 1000).toISOString()}` };
  if ((s.allowed & (1 << ACTION[need.action])) === 0) return { ok: false, end: "revoked", reason: `Autopilot's session no longer allows ${need.action}` };
  const left = capLeft(s, nowSec);
  if (need.outflow > left) {
    const until = nextUtcDay(nowSec);
    return { ok: false, end: null, capped: true, until, reason: `the session's daily cap has ${usdc(left)} left today, below the ${usdc(need.outflow)} this trade moves; it resets at ${new Date(until * 1000).toISOString()}` };
  }
  return { ok: true, session: s, capLeft: left };
}
