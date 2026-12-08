// The deployment the site describes, read from deployments/<cluster>.json at build time (next.config.mjs).
// Null when the record was not there at build time; pages then leave the addresses out.
export const DEPLOYMENT = process.env.TREDIO_DEPLOYMENT ? JSON.parse(process.env.TREDIO_DEPLOYMENT) : null;

// Where the source code is published (NEXT_PUBLIC_SOURCE_URL overrides it, for a fork).
export const SOURCE_URL = process.env.NEXT_PUBLIC_SOURCE_URL || "https://github.com/EmadQureshiKhi/Tredio";

export const SECURITY_EMAIL = "security@tredio.bid";

/** An address on the Solana Explorer, on the deployment's cluster. */
export const explorer = (address) =>
  `https://explorer.solana.com/address/${address}${DEPLOYMENT && DEPLOYMENT.cluster !== "mainnet" ? `?cluster=${DEPLOYMENT.cluster}` : ""}`;
