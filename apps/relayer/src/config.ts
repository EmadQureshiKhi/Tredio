import { readFileSync } from "node:fs";
import { keysFrom } from "@tredio/sdk";
import { z } from "zod";

const optional = <T extends z.ZodType>(inner: T) => z.preprocess((v) => (v === "" ? undefined : v), inner.optional());

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4100),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet"]).default("devnet"),
  HELIUS_API_KEYS: optional(z.string()),
  RPC_URLS: optional(z.string()),
  DEPLOYMENT_FILE: optional(z.string()),
  /** The sponsor's keypair file; the program's config names its address. */
  SPONSOR_KEYPAIR: z.string().min(1),
  /** Origins allowed to call from a browser, comma-separated. */
  ALLOWED_ORIGINS: z.string().default("http://localhost:3000"),
  PER_SIGNER_PER_HOUR: z.coerce.number().int().positive().default(240),
  PER_SIGNER_PER_DAY: z.coerce.number().int().positive().default(2_000),
  SOL_PER_SIGNER_PER_DAY: z.coerce.number().positive().default(0.05),
  SOL_PER_HOUR: z.coerce.number().positive().default(0.5),
  SOL_PER_DAY: z.coerce.number().positive().default(3),
  MAX_MICRO_LAMPORTS_PER_CU: z.coerce.bigint().default(200_000n),
  MIN_BALANCE_SOL: z.coerce.number().nonnegative().default(0.5),
  X402_SETTLES_PER_MINUTE: z.coerce.number().int().positive().default(60),
  /** Proxies in front that append to X-Forwarded-For (Caddy in front: 1); 0 limits by the socket's address. */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().nonnegative().default(0),
  /** Sponsor requests one address may send a minute. */
  SPONSOR_PER_ADDRESS_PER_MINUTE: z.coerce.number().int().positive().default(60),
  /** x402 verify and settle requests one address may send a minute. */
  /** Below the minute's settlements for everyone, so one address cannot take them all. */
  X402_PER_ADDRESS_PER_MINUTE: z.coerce.number().int().positive().default(10),
  /**
   * The smallest x402 payment settled, in USDC units (10,000 is 0.01 USDC, the API's price): settling
   * costs the sponsor a fee, so it never settles a payment worth less than Tredio charges (review, round 8).
   */
  X402_MIN_AMOUNT: z.coerce.bigint().positive().default(10_000n),
  /** Signers with their own per-signer limits, `address:perHour:perDay:solPerDay` comma-separated (the Autopilot executor's session key signs for every account it trades). */
  SIGNER_LIMITS: optional(z.string()),
  /**
   * The Tredio API (backend), which says which account a key acts for and what that account has
   * done: then each account's limits are its allowance, which grows with real use (the SDK's
   * standing.ts), in place of the flat per-signer terms above. Without it, the flat terms apply.
   */
  API_URL: optional(z.string().url()),
});

export type Config = z.infer<typeof schema> & { programs: { tredio: string; faucet: string }; treasury: string; usdcMint: string; lookupTables: string[]; heliusKeys: string[]; rpcUrls: string[]; origins: string[] };

export function loadConfig(env: Record<string, string | undefined>): Config {
  const c = schema.parse(env);
  const file = c.DEPLOYMENT_FILE ?? new URL(`../../../deployments/${c.SOLANA_CLUSTER}.json`, import.meta.url).pathname;
  const d = JSON.parse(readFileSync(file, "utf8")) as { programs: { tredio: string; faucet?: string }; roles: { treasury: string }; accounts: { usdcMint: string; lookupTable?: string } };
  return { ...c, programs: { tredio: d.programs.tredio, faucet: d.programs.faucet ?? "" }, treasury: d.roles.treasury, usdcMint: d.accounts.usdcMint, lookupTables: d.accounts.lookupTable ? [d.accounts.lookupTable] : [], heliusKeys: keysFrom(c.HELIUS_API_KEYS), rpcUrls: keysFrom(c.RPC_URLS), origins: keysFrom(c.ALLOWED_ORIGINS) };
}
