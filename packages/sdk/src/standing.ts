/**
 * Standing: what an account has done on Tredio, and what that earns it. New accounts cost nothing
 * to make, so what the sponsor pays for each one starts small and grows with real use, and the
 * rankings only rank accounts with a record. The sponsor, the API and the app read these rules
 * from here, so the allowance an account sees is the one the sponsor applies.
 *
 * Days with trades weigh the most: they take real time, which no number of fresh accounts buys.
 * Volume counts too (on mainnet it costs trading fees; on devnet the faucet's test USDC makes it
 * free, so it counts for less). #mainnet: revisit the weights against real fees.
 */

/** 0 a person, 1 the team's house liquidity, 2 the team's demo trader. */
export type AccountLabel = 0 | 1 | 2;

export interface Standing {
  /** UTC days on which the account traded (an outcome take or fill, a perp opened, a coin trade). */
  activeDays: number;
  /** USDC traded: outcome takes and fills, perp margin, coin trades. */
  volumeUsdc: number;
  /** Trades closed with a realized result: perps closed, settled or liquidated, and settled outcome series. */
  closedTrades: number;
  /** Whole days since the account opened (or first acted, for one opened before the indexer). */
  ageDays: number;
  label: AccountLabel;
  /** Opened on its own rent, with no activation ticket, so with no sign-up puzzle solved (the indexer's `sponsored` false). */
  selfOpened?: boolean;
}

export const NO_STANDING: Standing = { activeDays: 0, volumeUsdc: 0, closedTrades: 0, ageDays: 0, label: 0 };

/** What the sponsor pays for one account (all its keys together) per hour and per day. */
export interface Allowance {
  perHour: number;
  perDay: number;
  /** SOL a day, fees and rent. */
  solPerDay: number;
}

/**
 * The allowance's terms: a start, and what each day with trades and each 100 USDC traded add, up
 * to a ceiling. A new account's start covers opening it, a faucet draw and a first day of trading
 * (about 0.006 SOL of rent and fees on devnet, most of the rent returned as positions close).
 */
export const ALLOWANCE = {
  start: { perDay: 60, solPerDay: 0.015 },
  perActiveDay: { perDay: 25, solPerDay: 0.005 },
  per100Usdc: { perDay: 2, solPerDay: 0.0005 },
  /**
   * The most volume adds: trading with oneself (coin round trips, a perp opened and closed, two of
   * one's own accounts on a book) makes volume at no cost on devnet and at only the fees on mainnet,
   * so past this the allowance grows only with days traded (independent review, round 8).
   */
  volumeMax: { perDay: 400, solPerDay: 0.05 },
  max: { perDay: 2_000, solPerDay: 0.25 },
  /** Transactions an hour: a quarter of the day's, within these bounds (a new account may spend its day in one sitting). */
  hour: { min: 60, max: 240 },
  /**
   * Days with trades an account opened on its own rent (no ticket, no puzzle) needs before the sponsor pays
   * for it: one, so a wallet that opened its account through a Blink is sponsored in the app once that trade
   * lands; such accounts together use at most a fifth of the sponsor's budget (apps/relayer GROUP_SHARES).
   */
  selfOpenedDays: 1,
} as const;

/**
 * What a key gets before the API knows which account it acts for: its account's opening (a
 * sign-up) and the first moments of a new session, until the indexer sees the grant (seconds).
 * Less than a new account's allowance, so a fresh key is never worth more than the account it
 * belongs to.
 */
export const UNKNOWN_KEY_ALLOWANCE: Allowance = { perHour: 20, perDay: 20, solPerDay: 0.008 };

/**
 * The sponsor's allowance for an account that stands as `s`. Accounts the team runs (house
 * liquidity and demo traders, labelled on chain by the admin key, which no one else can do) get the
 * ceiling; everyone else's grows with use.
 */
export function allowanceOf(s: Standing): Allowance {
  const a = ALLOWANCE;
  // An account opened on its own rent skipped the sign-up puzzle, so opening many costs only rent; until it
  // has traded on a day, the sponsor pays nothing for it (its owner has SOL: the app falls back to the wallet paying).
  if (s.selfOpened && s.label === 0 && s.activeDays < a.selfOpenedDays) return { perHour: 0, perDay: 0, solPerDay: 0 };
  const hundreds = Math.max(0, s.volumeUsdc) / 100;
  const days = Math.max(0, s.activeDays);
  const team = s.label !== 0;
  const fromVolume = { perDay: Math.min(a.volumeMax.perDay, a.per100Usdc.perDay * hundreds), solPerDay: Math.min(a.volumeMax.solPerDay, a.per100Usdc.solPerDay * hundreds) };
  const perDay = team ? a.max.perDay : Math.min(a.max.perDay, Math.floor(a.start.perDay + a.perActiveDay.perDay * days + fromVolume.perDay));
  const sol = team ? a.max.solPerDay : Math.min(a.max.solPerDay, a.start.solPerDay + a.perActiveDay.solPerDay * days + fromVolume.solPerDay);
  return { perHour: Math.min(a.hour.max, Math.max(a.hour.min, Math.ceil(perDay / 4))), perDay, solPerDay: Math.round(sol * 1e6) / 1e6 };
}

/**
 * The bar a trader clears before the leaderboard and the copy-trading list rank them: enough
 * closed trades on enough different days that one lucky streak (or the luckiest of many fresh
 * accounts) does not top the list. Below it a trader is listed after the ranked ones, as building
 * a record. #mainnet: raise toward 20 closed trades on 14 days of the last 30.
 */
export const RANKED = { closedTrades: 10, activeDays: 3, volumeUsdc: 100 } as const;

/** What a trader still needs to be ranked; empty once they are. */
export function rankingNeeds(s: Pick<Standing, "closedTrades" | "activeDays" | "volumeUsdc">): Array<{ what: "closedTrades" | "activeDays" | "volumeUsdc"; have: number; need: number }> {
  return (["closedTrades", "activeDays", "volumeUsdc"] as const).filter((k) => s[k] < RANKED[k]).map((k) => ({ what: k, have: s[k], need: RANKED[k] }));
}

/**
 * Callers: a leaderboard rank needs this many resolved calls and a linked trading account that
 * has traded on this many days, so fresh identities (free to make) cannot fill the board.
 */
export const RANKED_CALLER = { resolvedCalls: 10, activeDays: 3 } as const;

/** Trend links an account may propose a day (each makes it a trend's surfacer): a few to start, more with days of trading. */
export function linksPerDay(s: Pick<Standing, "activeDays" | "label">): number {
  if (s.label === 1) return 20;
  return Math.min(20, 2 + 2 * Math.max(0, s.activeDays));
}
