import { readFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { keysFrom } from "@tredio/sdk";
import { z } from "zod";

const optional = <T extends z.ZodType>(inner: T) => z.preprocess((v) => (v === "" ? undefined : v), inner.optional());

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4600),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet"]).default("devnet"),
  /** Helius API keys, comma-separated: requests rotate over them within each key's limits. */
  HELIUS_API_KEYS: optional(z.string()),
  /** Extra RPC endpoints tried after the keys. */
  RPC_URLS: optional(z.string()),
  DEPLOYMENT_FILE: optional(z.string()),
  /** The keypair that pays report fees; the registry does not trust it for anything else. */
  SUBMITTER_KEYPAIR: z.string().min(1),
  /** The signers' base URLs, comma-separated, and the bearer token they accept from this coordinator. */
  SIGNER_URLS: z.string().min(1),
  SIGNER_TOKEN: z.string().min(16),
  /**
   * The signers a proposal goes to first, comma-separated, in order (each one of SIGNER_URLS), the
   * same every time. By default the enclave (the deployment's `enclave.url`) and then hosts from a
   * window that slides along SIGNER_URLS by one host every SIGNER_ROTATION_SEC, as many as the
   * registry's threshold. The others are asked only when one of these refuses, fails or has not
   * answered within SIGNER_HEDGE_MS.
   */
  SIGNER_PRIMARY_URLS: optional(z.string()),
  /** How long each turn of the hosts' window lasts (seconds); 0 keeps the hosts in SIGNER_URLS order. */
  SIGNER_ROTATION_SEC: z.coerce.number().int().min(0).default(300),
  SIGNER_HEDGE_MS: z.coerce.number().int().positive().default(8_000),
  BACKEND_URL: z.string().url().default("http://localhost:4000"),
  /** The backend's ORACLE_TOKEN. */
  BACKEND_TOKEN: z.string().min(16),
  RUN_INTERVAL_SEC: z.coerce.number().int().positive().default(60),
  MAX_SAMPLES_PER_RUN: z.coerce.number().int().positive().default(24),
  MAX_CANDIDATES_PER_RUN: z.coerce.number().int().min(0).default(2),
  /** Live slots: equal to the backend's MAX_LIVE_TRENDS. */
  MAX_LIVE_TRENDS: z.coerce.number().int().positive().default(24),
  HEARTBEAT_SEC: z.coerce.number().int().positive().default(420),
  DEVIATION_BPS: z.coerce.number().int().positive().default(100),
  MIN_CREATE_INDEX_POINTS: z.coerce.number().nonnegative().default(5),
  MIN_BALANCE_SOL: z.coerce.number().nonnegative().default(0.2),
});

export type Config = z.infer<typeof schema> & { registry: Address; heliusKeys: string[]; rpcUrls: string[]; signerUrls: string[]; primaryUrls: string[]; enclaveUrls: string[] };

const url = (u: string) => u.replace(/\/$/, "");

export function loadConfig(env: Record<string, string | undefined>): Config {
  const c = schema.parse(env);
  const file = c.DEPLOYMENT_FILE ?? new URL(`../../../deployments/${c.SOLANA_CLUSTER}.json`, import.meta.url).pathname;
  const deployment = JSON.parse(readFileSync(file, "utf8")) as { accounts: { registry: Address }; enclave?: { url?: string } };
  const signerUrls = keysFrom(c.SIGNER_URLS).map(url);
  const primaryUrls = keysFrom(c.SIGNER_PRIMARY_URLS).map(url);
  const stray = primaryUrls.filter((u) => !signerUrls.includes(u));
  if (stray.length) throw new Error(`SIGNER_PRIMARY_URLS names signers SIGNER_URLS does not: ${stray.join(", ")}`);
  const enclaveUrls = deployment.enclave?.url ? [url(deployment.enclave.url)] : [];
  return { ...c, registry: deployment.accounts.registry, heliusKeys: keysFrom(c.HELIUS_API_KEYS), rpcUrls: keysFrom(c.RPC_URLS), signerUrls, primaryUrls, enclaveUrls };
}
