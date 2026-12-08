import { readFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { failureLine, keysFrom } from "@tredio/sdk";
import { z } from "zod";
import { untilSec } from "./plan";

const optional = <T extends z.ZodType>(inner: T) => z.preprocess((v) => (v === "" ? undefined : v), inner.optional());

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4900),
  /** Demo traders run on devnet only. */
  SOLANA_CLUSTER: z.literal("devnet").default("devnet"),
  HELIUS_API_KEYS: optional(z.string()),
  RPC_URLS: optional(z.string()),
  DEPLOYMENT_FILE: optional(z.string()),
  /** The personas (see personas.example.json); keypair paths in it are relative to the file. */
  PERSONAS_FILE: z.string().min(1),
  /** The program admin: labels every persona account as a bot when it opens. */
  ADMIN_KEYPAIR: optional(z.string()),
  /** Optional: tops persona wallets up with SOL for fees and rent when they run low. */
  FUNDER_KEYPAIR: optional(z.string()),
  PERSONA_MIN_SOL: z.coerce.number().nonnegative().default(0.05),
  PERSONA_TOPUP_SOL: z.coerce.number().positive().default(0.2),
  /** The last moment the personas act: a UTC date (to the end of that day) or a full timestamp. */
  ACTIVITY_UNTIL: z.string().min(10),
  /** Actions across all personas a day, at random moments over their waking hours. */
  ACTIONS_PER_DAY: z.coerce.number().positive().default(900),
  MIN_GAP_SEC: z.coerce.number().nonnegative().default(5),
  /** Faucet draws: below FAUCET_BELOW_USDC in the account, draw FAUCET_DRAW_USDC (the faucet's daily limit applies). */
  FAUCET_BELOW_USDC: z.coerce.number().nonnegative().default(20),
  FAUCET_DRAW_USDC: z.coerce.number().positive().default(200),
  /** How long each session grant lasts (at most 30 days); it is renewed when less than a day is left. */
  SESSION_DAYS: z.coerce.number().positive().max(30).default(7),
  /**
   * Tredio's API, for the personas' social side (calls, posts, signals, copies and Autopilot rules);
   * without it they only trade. The personas sign in with their own keys, as the app does.
   */
  API_URL: optional(z.string().url()),
  /** Social turns a day across all personas are the sum of their call and post rates, times this. */
  SOCIAL_PACE: z.coerce.number().nonnegative().default(1),
  /** Ignore the personas' waking hours (for trials). */
  ALWAYS_AWAKE: z.enum(["true", "false"]).default("false"),
});

export type Config = z.infer<typeof schema> & { registry: Address; usdcMint: Address; heliusKeys: string[]; rpcUrls: string[]; until: number };

export function loadConfig(env: Record<string, string | undefined>): Config {
  const c = schema.parse(env);
  const file = c.DEPLOYMENT_FILE ?? new URL(`../../../deployments/${c.SOLANA_CLUSTER}.json`, import.meta.url).pathname;
  const deployment = JSON.parse(readFileSync(file, "utf8")) as { accounts: { registry: Address; usdcMint: Address } };
  return { ...c, registry: deployment.accounts.registry, usdcMint: deployment.accounts.usdcMint, heliusKeys: keysFrom(c.HELIUS_API_KEYS), rpcUrls: keysFrom(c.RPC_URLS), until: untilSec(c.ACTIVITY_UNTIL) };
}

/** Removes anything that looks like an API key from text bound for logs or /health. */
export const redact = (s: string) => s.replace(/(api-key=|apikey=|key=)[^&\s"']+/gi, "$1***");

/** A failure as one line for logs and /health (the program's error name first: `failureLine`), keys removed. */
export const explain = (e: unknown): string => redact(failureLine(e));
