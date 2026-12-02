import { readFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { keysFrom } from "@tredio/sdk";
import { z } from "zod";

const optional = <T extends z.ZodType>(inner: T) => z.preprocess((v) => (v === "" ? undefined : v), inner.optional());
const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "a base58 address");

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4400),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet"]).default("devnet"),
  /** Helius API keys, comma-separated: requests rotate over them within each key's limits. */
  HELIUS_API_KEYS: optional(z.string()),
  /** More RPC endpoints, tried after the keys and before the public one. */
  RPC_URLS: optional(z.string()),
  /** A deployment file other than deployments/<cluster>.json. */
  DEPLOYMENT_FILE: optional(z.string()),
  /** The backend's database: the executor reads and writes its Autopilot tables (the backend owns the schema). */
  DATABASE_URL: z.string().min(1),
  /** A Postgres schema to work in instead of the default search path (trials on a scratch schema). */
  DATABASE_SCHEMA: optional(z.string().regex(/^[a-z_][a-z0-9_]*$/)),
  /**
   * The executor's session key: a keypair file whose address is the backend's AUTOPILOT_SESSION_KEY.
   * Accounts grant this key a session; it signs their Autopilot trades. Without it only the bot trades.
   */
  AUTOPILOT_SESSION_KEYPAIR: optional(z.string()),
  /** The Tredio bot: its trading account and the keypair file of the session key that account granted. */
  AUTOPILOT_BOT_TRADING_ACCOUNT: optional(address),
  AUTOPILOT_BOT_SESSION_KEYPAIR: optional(z.string()),
  /** The sponsor (apps/relayer), which pays fees and position rent; tried first. */
  AUTOPILOT_SPONSOR_URL: optional(z.string().url()),
  /** A keypair file that pays fees and rent itself when the sponsor is not set or refuses for now. */
  AUTOPILOT_FEE_PAYER_KEYPAIR: optional(z.string()),
  TICK_SEC: z.coerce.number().int().min(5).default(15),
  /** How far past the index now an opening may fill (its acceptable index), basis points. */
  OPEN_SLIPPAGE_BPS: z.coerce.number().int().min(10).max(2_000).default(300),
  /** Pause a rule after this many failed orders in a row. */
  MAX_CONSECUTIVE_FAILURES: z.coerce.number().int().positive().default(3),
  /** Give up on an order after this many attempts that did not reach the chain. */
  MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  /** How old a Nansen smart-money reading may be and still count (seconds). */
  NETFLOW_MAX_AGE_SEC: z.coerce.number().int().positive().default(12 * 3600),
  /** Micro-lamports per compute unit on what the executor sends. */
  PRIORITY_FEE: z.coerce.bigint().default(10_000n),
  /** The backend's SIGNALS_SECRET (64 hex), so follows of a paid signals channel copy its signals. Without it those follows wait. */
  SIGNALS_SECRET: optional(z.string().regex(/^[0-9a-f]{64}$/, "64 hex characters")),
  /** Any value halts openings from the environment, on top of the admin kill switch. */
  KILL_SWITCH: optional(z.string()),
});

export interface Deployment {
  cluster: "devnet" | "mainnet";
  programs: { tredio: Address };
  accounts: { config: Address; registry: Address; pool: Address; usdcMint: Address };
}

export type Config = z.infer<typeof schema> & {
  deployment: Deployment;
  heliusKeys: string[];
  rpcUrls: string[];
  bot: { account: Address; keypair: string } | null;
};

export function loadConfig(env: Record<string, string | undefined>): Config {
  const c = schema.parse(env);
  const file = c.DEPLOYMENT_FILE ?? new URL(`../../../deployments/${c.SOLANA_CLUSTER}.json`, import.meta.url).pathname;
  const deployment = JSON.parse(readFileSync(file, "utf8")) as Deployment;
  if (Boolean(c.AUTOPILOT_BOT_TRADING_ACCOUNT) !== Boolean(c.AUTOPILOT_BOT_SESSION_KEYPAIR)) throw new Error("set AUTOPILOT_BOT_TRADING_ACCOUNT and AUTOPILOT_BOT_SESSION_KEYPAIR together");
  if (!c.AUTOPILOT_SPONSOR_URL && !c.AUTOPILOT_FEE_PAYER_KEYPAIR) throw new Error("set AUTOPILOT_SPONSOR_URL, AUTOPILOT_FEE_PAYER_KEYPAIR or both: something must pay fees and position rent");
  const bot = c.AUTOPILOT_BOT_TRADING_ACCOUNT && c.AUTOPILOT_BOT_SESSION_KEYPAIR ? { account: c.AUTOPILOT_BOT_TRADING_ACCOUNT as Address, keypair: c.AUTOPILOT_BOT_SESSION_KEYPAIR } : null;
  return { ...c, deployment, heliusKeys: keysFrom(c.HELIUS_API_KEYS), rpcUrls: keysFrom(c.RPC_URLS), bot };
}

/** Removes anything that looks like an API key from text bound for logs or /health. */
export const redact = (s: string) => s.replace(/(api-key=|apikey=|key=)[^&\s"']+/gi, "$1***");
