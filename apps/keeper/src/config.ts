import { readFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { keysFrom } from "@tredio/sdk";
import { z } from "zod";

const optional = <T extends z.ZodType>(inner: T) => z.preprocess((v) => (v === "" ? undefined : v), inner.optional());

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4200),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet"]).default("devnet"),
  HELIUS_API_KEYS: optional(z.string()),
  RPC_URLS: optional(z.string()),
  DEPLOYMENT_FILE: optional(z.string()),
  /** The keypair that pays the keeper's fees and the rent of the markets it opens. */
  KEEPER_KEYPAIR: z.string().min(1),
  SCAN_INTERVAL_SEC: z.coerce.number().int().positive().default(20),
  /** Series windows to open, seconds, comma-separated (24 hours and 7 days by default). */
  SERIES_WINDOWS: z.string().default("86400,604800"),
  COINS: z.enum(["true", "false"]).default("true"),
  SETTLE_DELAY_SEC: z.coerce.number().int().min(0).default(30),
  CONCURRENCY: z.coerce.number().int().min(1).max(8).default(3),
  MIN_BALANCE_SOL: z.coerce.number().nonnegative().default(0.5),
});

export type Config = z.infer<typeof schema> & { registry: Address; heliusKeys: string[]; rpcUrls: string[]; windows: number[] };

export function loadConfig(env: Record<string, string | undefined>): Config {
  const c = schema.parse(env);
  const file = c.DEPLOYMENT_FILE ?? new URL(`../../../deployments/${c.SOLANA_CLUSTER}.json`, import.meta.url).pathname;
  const deployment = JSON.parse(readFileSync(file, "utf8")) as { accounts: { registry: Address } };
  const windows = keysFrom(c.SERIES_WINDOWS).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return { ...c, registry: deployment.accounts.registry, heliusKeys: keysFrom(c.HELIUS_API_KEYS), rpcUrls: keysFrom(c.RPC_URLS), windows };
}
