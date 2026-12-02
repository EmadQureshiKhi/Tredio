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

export type Config = z.infer<typeof schema> & { registry: Address; heliusKeys: string[]; rpcUrls: string[]; signerUrls: string[] };

export function loadConfig(env: Record<string, string | undefined>): Config {
  const c = schema.parse(env);
  const file = c.DEPLOYMENT_FILE ?? new URL(`../../../deployments/${c.SOLANA_CLUSTER}.json`, import.meta.url).pathname;
  const deployment = JSON.parse(readFileSync(file, "utf8")) as { accounts: { registry: Address } };
  return { ...c, registry: deployment.accounts.registry, heliusKeys: keysFrom(c.HELIUS_API_KEYS), rpcUrls: keysFrom(c.RPC_URLS), signerUrls: keysFrom(c.SIGNER_URLS).map((u) => u.replace(/\/$/, "")) };
}
