// Units: USDC and outcome tokens have 6 decimals; the index has 6 decimals (1e6 is one point).
export const USDC = 1_000_000n;
export const INDEX_SCALE = 1_000_000n;
export const TICK = 1_000n;
export const LOT = 1_000n;
export const WINDOW_24H = 86_400n;
export const WINDOW_7D = 604_800n;

export const usdcToUnits = (usdc: number) => BigInt(Math.round(usdc * 1e6));
export const unitsToUsdc = (units: bigint) => Number(units) / 1e6;
export const pointsToIndex = (points: number) => BigInt(Math.round(points * 1e6));
export const indexToPoints = (index: bigint) => Number(index) / 1e6;

/** Sizes of the keypair accounts the client creates before the program claims them. */
export const REGISTRY_SPACE = 234_336n;
export const MARKET_SPACE = 20_576n;
