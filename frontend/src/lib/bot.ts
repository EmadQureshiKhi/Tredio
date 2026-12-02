/**
 * The Tredio bot: the trading account whose public Autopilot rules trade attention perps, the
 * natural first leader to follow (backend AUTOPILOT_BOT_ACCOUNT). Unset, the app shows no bot.
 * Solana addresses are case-sensitive, so they are compared exactly.
 */
export const BOT_ACCOUNT: string | null = process.env.NEXT_PUBLIC_TREDIO_BOT_ACCOUNT?.trim() || null;

export const isBot = (account: string | null | undefined) => Boolean(account) && BOT_ACCOUNT !== null && account === BOT_ACCOUNT;
