/**
 * The backend origin the browser calls directly. The backend's FRONTEND_URL (its CORS allowlist)
 * must list this panel's origin. Inlined at build time, like every NEXT_PUBLIC_ variable.
 */
export const BACKEND_URL = (process.env.NEXT_PUBLIC_BACKEND_URL || "http://localhost:4000").replace(/\/+$/, "");

/** The Solana cluster Tredio runs on, for explorer links. #mainnet */
export const SOLANA_CLUSTER: "devnet" | "mainnet" = process.env.NEXT_PUBLIC_SOLANA_CLUSTER === "mainnet" ? "mainnet" : "devnet";

/** An address or transaction on the Solana Explorer, on this cluster. */
export function explorerUrl(kind: "address" | "tx", id: string): string {
  return `https://explorer.solana.com/${kind}/${id}${SOLANA_CLUSTER === "mainnet" ? "" : `?cluster=${SOLANA_CLUSTER}`}`;
}

/**
 * Wallets expected to be admins. Only a hint for the sign-in screen: the backend checks its own
 * ADMIN_WALLETS on every request, so this list grants nothing. Addresses are case-sensitive.
 */
export const ADMIN_WALLET_HINT: readonly string[] = (process.env.NEXT_PUBLIC_ADMIN_WALLETS ?? "")
  .split(",")
  .map((w) => w.trim())
  .filter(Boolean);
