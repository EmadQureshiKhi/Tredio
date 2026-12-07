import type { Address } from "@solana/kit";
import devnet from "../../../deployments/devnet.json";

/** Cluster and service settings, from the environment at build time. */

/** A deployment file (`deployments/<cluster>.json`): program ids, the programs' accounts, roles, the oracle's signer set and parameters. */
export interface Deployment {
  network: string;
  cluster: "devnet" | "mainnet";
  explorer: string;
  programs: { tredio: Address; faucet: Address };
  accounts: { config: Address; vault: Address; registry: Address; pool: Address; usdcMint: Address; lookupTable?: Address };
  roles: { admin: Address; upgradeAuthority: Address; sponsor: Address; ticketSigner: Address; treasury: Address };
  /** `operators`: who runs each signer key and where (deploy/signer/OPERATORS.md). */
  oracle: { signers: Address[]; threshold: number; operators: Array<{ address: string; url: string; kind: "host" | "enclave"; operator: string; where: string; note?: string }> };
  /** The Squads multisig whose vault holds the programs' upgrade authority (scripts/squads.ts). */
  squads?: { program: Address; multisig: Address; vault: Address; threshold: number; members: Address[] };
  params: { passkeyRpId: string; faucetDailyLimit?: number; seriesTestWindow?: number; bookTakerFeeBps?: number; maxOpenInterestPerSide?: number } & Record<string, unknown>;
}

/** The programs on this cluster. #mainnet: import deployments/mainnet.json once it describes the live programs. */
export const DEPLOYMENT = devnet as unknown as Deployment;
export const CLUSTER = DEPLOYMENT.cluster;
export const IS_DEVNET = CLUSTER === "devnet";

const url = (value: string | undefined, fallback: string) => (value && value.trim() ? value.trim() : fallback).replace(/\/$/, "");
const listOf = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Tredio's API (backend). */
export const BACKEND_URL = url(process.env.NEXT_PUBLIC_API_URL, "http://localhost:4000");
/** The sponsor that pays fees and rent for Tredio transactions (apps/relayer). */
export const SPONSOR_URL = url(process.env.NEXT_PUBLIC_SPONSOR_URL, "http://localhost:4100");
export const APP_URL = url(process.env.NEXT_PUBLIC_APP_URL, "http://localhost:3000");

/**
 * RPC endpoints. Helius browser keys (NEXT_PUBLIC_HELIUS_KEYS) must be keys locked to this app's
 * origins in Helius' dashboard, since the bundle ships them; never a service's key. Extra endpoints
 * (NEXT_PUBLIC_RPC_URLS) follow them, and the cluster's public endpoint is always last.
 */
export const HELIUS_KEYS: readonly string[] = listOf(process.env.NEXT_PUBLIC_HELIUS_KEYS);
export const RPC_URLS: readonly string[] = listOf(process.env.NEXT_PUBLIC_RPC_URLS);

/**
 * The WebAuthn relying party passkeys sign for. The program checks SHA-256 of it against its
 * config, so passkeys are offered only on origins under this domain (account/passkeys.ts checks).
 */
export const PASSKEY_RP_ID = (process.env.NEXT_PUBLIC_PASSKEY_RP_ID || DEPLOYMENT.params.passkeyRpId).trim();

/** The Solana Explorer, with the cluster in every link. */
export const EXPLORER_NAME = "Solana Explorer";
const clusterQuery = CLUSTER === "mainnet" ? "" : `?cluster=${CLUSTER}`;
export const explorerTx = (signature: string) => `https://explorer.solana.com/tx/${signature}${clusterQuery}`;
export const explorerAddress = (address: string) => `https://explorer.solana.com/address/${address}${clusterQuery}`;
/** Solscan, the second explorer the status page links. */
export const solscanAddress = (address: string) => `https://solscan.io/account/${address}${clusterQuery}`;

/** USDC, outcome tokens and trend coins carry 6 decimals; the index has 6 decimals (1e6 is one point). */
export const USDC_DECIMALS = 6;
export const COIN_DECIMALS = 6;

/** #mainnet: true once the app runs against mainnet programs. */
export const IS_MAINNET = (CLUSTER as string) === "mainnet";
