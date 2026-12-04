import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cluster } from "@tredio/sdk";

/**
 * A deployment file (`deployments/<cluster>.json` at the repository root): the program ids, the
 * program's own accounts (config, vault, registry, pool, the USDC mint), the roles (admin, sponsor,
 * ticket signer, treasury), the oracle's signer set and threshold, and the parameters the programs
 * were set up with.
 */
export interface Deployment {
  network: string;
  cluster: Cluster;
  explorer: string;
  programs: { tredio: string; faucet: string };
  accounts: { config: string; vault: string; registry: string; pool: string; usdcMint: string; lookupTable?: string };
  roles: { admin: string; upgradeAuthority: string; sponsor: string; ticketSigner: string; treasury: string };
  oracle: { signers: string[]; threshold: number; hosts?: string[] };
  /** The enclave signer: where it answers, the image it must run and the coordinator it answers to. */
  enclave?: { url: string; image: string; imageDigest: string; commit: string; coordinator: string; signer?: string };
  params: Record<string, unknown> & { passkeyRpId: string; faucetDailyLimit?: number };
}

/** Reads `deployments/<cluster>.json` from the repository root. */
export function loadDeployment(cluster: Cluster, root = join(import.meta.dir, "..", "..")): Deployment {
  return JSON.parse(readFileSync(join(root, "deployments", `${cluster}.json`), "utf8")) as Deployment;
}

/** The explorer page of a transaction signature on the deployment's cluster. */
export const txUrl = (cluster: Cluster, signature: string) => `https://explorer.solana.com/tx/${signature}${cluster === "mainnet" ? "" : `?cluster=${cluster}`}`;
/** The explorer page of an address on the deployment's cluster. */
export const addressUrl = (cluster: Cluster, address: string) => `https://explorer.solana.com/address/${address}${cluster === "mainnet" ? "" : `?cluster=${cluster}`}`;

/** The x402 network id (CAIP-2) of a cluster: `solana:` and the first 32 characters of its genesis hash. */
export const X402_NETWORK: Record<Cluster, string> = {
  devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  mainnet: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};
