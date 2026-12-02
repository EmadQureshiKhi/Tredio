import { readFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { keysFrom } from "@tredio/sdk";
import { z } from "zod";
import type { QuoteParams } from "./quote";

const optional = <T extends z.ZodType>(inner: T) => z.preprocess((v) => (v === "" ? undefined : v), inner.optional());
const price = z.coerce.number().min(0).max(0.5);

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4300),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet"]).default("devnet"),
  /** Helius API keys, comma-separated; requests rotate over them within each key's limits. */
  HELIUS_API_KEYS: optional(z.string()),
  RPC_URLS: optional(z.string()),
  DEPLOYMENT_FILE: optional(z.string()),
  /** The house wallet: owns the house trading account, signs its orders and pays its fees and rent. */
  MM_KEYPAIR: z.string().min(1),
  /** The program admin, which labels the house account once (defaults to the faucet admin). */
  LABEL_ADMIN_KEYPAIR: optional(z.string()),
  /** The faucet admin, which mints test USDC to the house on devnet. Without it the house is never topped up. */
  FAUCET_ADMIN_KEYPAIR: optional(z.string()),
  /** USDC the house account should hold; on devnet it is topped up to this when it falls below half. */
  TARGET_USDC: z.coerce.number().nonnegative().default(5000),
  /** Series quoted at once, shorter windows first. */
  MAX_SERIES: z.coerce.number().int().positive().default(24),
  /** Tokens per side the house keeps per quoted series, minted as complete sets when it runs low. */
  SETS_PER_SERIES: z.coerce.number().positive().default(100),
  /** Most USDC resting in bids per series. */
  MAX_BID_USDC_PER_SERIES: z.coerce.number().positive().default(200),
  HALF_SPREAD: price.default(0.03),
  LEVEL_STEP: price.default(0.01),
  LEVELS: z.coerce.number().int().min(1).max(4).default(2),
  LEVEL_TOKENS: z.coerce.number().positive().default(20),
  MAX_SKEW: price.default(0.03),
  INVENTORY_LIMIT: z.coerce.number().positive().default(60),
  EXPIRY_WIDEN: price.default(0.04),
  EXPIRY_WIDEN_SEC: z.coerce.number().int().positive().default(3600),
  REPORT_WIDEN: price.default(0.02),
  REPORT_WIDEN_SEC: z.coerce.number().int().nonnegative().default(30),
  REPORT_INTERVAL_SEC: z.coerce.number().int().positive().default(420),
  /** Re-quote a side when a level is this many 0.001 ticks away from where it should be. */
  REQUOTE_TICKS: z.coerce.number().int().positive().default(10),
  STOP_BEFORE_EXPIRY_SEC: z.coerce.number().int().nonnegative().default(60),
  /** Collect a seat's proceeds once they reach this much USDC or tokens. */
  COLLECT_MIN: z.coerce.number().nonnegative().default(1),
  CYCLE_SEC: z.coerce.number().int().positive().default(15),
  /** Every this many cycles: redeem ended series and check the house's funding. */
  RECYCLE_EVERY: z.coerce.number().int().positive().default(8),
  /** How far back ended series are looked at for leftovers, seconds. */
  RECYCLE_LOOKBACK_SEC: z.coerce.number().int().positive().default(3 * 86_400),
  MIN_BALANCE_SOL: z.coerce.number().nonnegative().default(0.2),
  /** Pull every quote when the process stops. */
  CANCEL_ON_EXIT: z.enum(["true", "false"]).default("true"),
});

export type Config = z.infer<typeof schema> & {
  registry: Address;
  usdcMint: Address;
  heliusKeys: string[];
  rpcUrls: string[];
  quote: QuoteParams;
};

export function loadConfig(env: Record<string, string | undefined>): Config {
  const c = schema.parse(env);
  const file = c.DEPLOYMENT_FILE ?? new URL(`../../../deployments/${c.SOLANA_CLUSTER}.json`, import.meta.url).pathname;
  const deployment = JSON.parse(readFileSync(file, "utf8")) as { accounts: { registry: Address; usdcMint: Address } };
  const quote: QuoteParams = {
    halfSpread: c.HALF_SPREAD,
    levelStep: c.LEVEL_STEP,
    levels: c.LEVELS,
    levelTokens: c.LEVEL_TOKENS,
    maxSkew: c.MAX_SKEW,
    inventoryLimit: c.INVENTORY_LIMIT,
    expiryWiden: c.EXPIRY_WIDEN,
    expiryWidenSec: c.EXPIRY_WIDEN_SEC,
    reportWiden: c.REPORT_WIDEN,
    reportWidenSec: c.REPORT_WIDEN_SEC,
    reportIntervalSec: c.REPORT_INTERVAL_SEC,
  };
  return { ...c, registry: deployment.accounts.registry, usdcMint: deployment.accounts.usdcMint, heliusKeys: keysFrom(c.HELIUS_API_KEYS), rpcUrls: keysFrom(c.RPC_URLS), quote };
}

/** Removes anything that looks like an API key from text bound for logs or /health. */
export const redact = (s: string) => s.replace(/(api-key=|apikey=|key=)[^&\s"']+/gi, "$1***");

/**
 * A failure as one line: the message, plus the program's error name or failing log lines from a
 * landed transaction (`TxError`) or from a rejected simulation (the error's context).
 */
export function explain(e: unknown): string {
  const err = e as { message?: string; logs?: string[]; context?: { logs?: string[] } };
  const logs = err?.logs ?? err?.context?.logs ?? [];
  const named = logs.map((l) => /Error Code: (\w+)/.exec(l)?.[1]).find(Boolean);
  const detail = named ?? logs.filter((l) => /Error|failed|insufficient/i.test(l)).slice(-2).join(" | ");
  return redact(`${err?.message ?? String(e)}${detail ? ` (${detail})` : ""}`).slice(0, 400);
}
