/** The program config's pause bits (state.rs `pause`): each stops one area; the operator adds them, only the admin clears them. */
export const PAUSE = {
  /** Opening trading accounts. */
  ACCOUNTS: 1 << 0,
  /** New series and complete sets. */
  SERIES: 1 << 1,
  /** Placing orders on the book. */
  BOOK: 1 << 2,
  /** Perp opens (`request_open`); closes, liquidations and settlement keep working. */
  PERPS: 1 << 3,
  /** Oracle reports and listings. */
  REPORTS: 1 << 4,
} as const;
