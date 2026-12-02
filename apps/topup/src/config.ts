import { keysFrom } from "@tredio/sdk";
import { z } from "zod";
import { lamports, parseTargets, type Target } from "./targets";

const optional = <T extends z.ZodType>(inner: T) => z.preprocess((v) => (v === "" ? undefined : v), inner.optional());
const sol = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((v) => lamports(v));

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4500),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet"]).default("devnet"),
  HELIUS_API_KEYS: optional(z.string()),
  RPC_URLS: optional(z.string()),
  /** The keypair file the refills are paid from. */
  TREASURY_KEYPAIR: z.string().min(1),
  /** SOL the treasury never spends below. */
  TREASURY_FLOOR_SOL: sol("1"),
  /** Below this the treasury reports itself low: ask for a refill. */
  TREASURY_LOW_SOL: sol("3"),
  /** The keys to keep funded, highest priority first: name=address@min/target, in SOL. */
  TARGETS: z.string().min(1),
  /** The most one key receives a day. */
  DAILY_CAP_SOL: sol("5"),
  CHECK_INTERVAL_SEC: z.coerce.number().int().positive().default(120),
  COOLDOWN_SEC: z.coerce.number().int().nonnegative().default(600),
  /** Plan and report, send nothing. */
  DRY_RUN: z.enum(["on", "off"]).default("off"),
  STATE_FILE: z.string().default(".topup-state.json"),
});

export type Config = z.infer<typeof schema> & { targets: Target[]; heliusKeys: string[]; rpcUrls: string[] };

export function loadConfig(env: Record<string, string | undefined>): Config {
  const c = schema.parse(env);
  return { ...c, targets: parseTargets(c.TARGETS), heliusKeys: keysFrom(c.HELIUS_API_KEYS), rpcUrls: keysFrom(c.RPC_URLS) };
}
