/** The root of every portfolio query for an account, so one invalidation refreshes them all. Addresses are case-sensitive: never lowercase them. */
export const portfolioKey = (address: string | undefined) => ["portfolio", address] as const;
