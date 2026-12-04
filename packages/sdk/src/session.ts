// What a session key may do on chain, and what that lets it do in Tredio's API.
//
// The program gives each session key an allowlist of trading actions, one bit each
// (programs/tredio/src/state.rs `action`), checked on every instruction the key signs. The API
// signs in the account's wallet or any of its active session keys, and the token it answers carries
// scopes that follow from that: the owner, and a session holding every action bit (the app's own
// device session), may do everything; a narrower session (an agent's, a trading bot's) may read the
// account's own state, and backtest perp rules if it may place perp orders, but never change the
// account's settings or speak in its name.

/** One bit per kind of trading instruction (state.rs `action`). */
export const SESSION_ACTIONS = { mintSets: 0, redeem: 1, placeOrder: 2, cancelOrder: 3, perpOrder: 4, seatTransfer: 5, coinTrade: 6, claim: 7 } as const;
export type SessionAction = keyof typeof SESSION_ACTIONS;
/** Every action bit (state.rs `action::ALL`): what the app grants its own device session at sign-up. */
export const ALL_SESSION_ACTIONS = (1 << Object.keys(SESSION_ACTIONS).length) - 1;

/** The actions a session's `allowed` bits name, in bit order. */
export const sessionActionNames = (allowed: number): SessionAction[] =>
  (Object.entries(SESSION_ACTIONS) as Array<[SessionAction, number]>).filter(([, bit]) => (allowed & (1 << bit)) !== 0).map(([name]) => name);

/** Whether `allowed` holds every action bit, as the app's own session does. */
export const holdsEveryAction = (allowed: number): boolean => (allowed & ALL_SESSION_ACTIONS) === ALL_SESSION_ACTIONS;

/**
 * What a signed-in API token may do, beyond signing itself out:
 * - `read`: read the account's own state in the API (Autopilot rules, the grant, follows, alerts, watches, signal access);
 * - `perps`: backtest Autopilot rules, which simulate the perp trades such a key may place;
 * - `account`: change the account's settings or act in its name (rules, the Autopilot grant, follows,
 *   alerts, notifications, proposed links, watches, signal purchases and their viewing keys, owner approvals).
 */
export const API_SCOPES = ["read", "perps", "account"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** Who signed an API sign-in: the account's wallet owner, or one of its session keys with its on-chain action bits. */
export type ApiSigner = { kind: "wallet" } | { kind: "session"; allowed: number };

/** The scopes a signer's token carries. */
export function apiScopes(signer: ApiSigner): ApiScope[] {
  if (signer.kind === "wallet") return [...API_SCOPES];
  const allowed = signer.allowed & ALL_SESSION_ACTIONS;
  if (holdsEveryAction(allowed)) return [...API_SCOPES];
  const scopes: ApiScope[] = [];
  if (allowed !== 0) scopes.push("read");
  if ((allowed & (1 << SESSION_ACTIONS.perpOrder)) !== 0) scopes.push("perps");
  return scopes;
}
