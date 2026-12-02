import { keysFrom } from "@tredio/sdk";
import { z } from "zod";

// #mainnet: SOLANA_CLUSTER picks deployments/<cluster>.json and the RPC hosts; nothing else differs.

/** Empty values count as unset, so `.env` files can keep every key. */
const opt = <T extends z.ZodType>(t: T) => z.preprocess((v) => (v === "" ? undefined : v), t.optional());
const int = (def: number, min = 0) => z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(min).default(def));

const Env = z.object({
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet"]).default("devnet"),
  /** Helius API keys, comma-separated; requests spread over them within each key's limits, then the public endpoint. */
  HELIUS_API_KEYS: opt(z.string()),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  INDEXER_SCHEMA: z.string().regex(/^[a-z_][a-z0-9_]*$/, "INDEXER_SCHEMA must be a plain lowercase identifier").default("indexer"),
  /** With no cursor yet: read transactions from this slot on (inclusive). */
  START_SLOT: opt(z.coerce.number().int().nonnegative()),
  /** With no cursor yet: read transactions from the slot after this transaction's. */
  START_SIGNATURE: opt(z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/, "START_SIGNATURE must be a base58 transaction signature")),
  /** Pause between polls once caught up. */
  POLL_MS: int(2000, 100),
  /** Transactions fetched at once. */
  FETCH_CONCURRENCY: int(6, 1),
  /** Transactions (whole slots) committed per database transaction. */
  CHUNK_SIZE: int(50, 1),
  DEPLOYMENTS_FILE: opt(z.string().min(1)),
  PORT: int(4700, 1),
  /** /health answers 503 when the indexer last held the chain's head longer ago than this. */
  MAX_LAG_SEC: int(60, 1),
  /** /live answers 503 when the loop has not made progress or retried for this long. */
  LIVE_TIMEOUT_SEC: int(300, 10),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Config = Omit<z.infer<typeof Env>, "HELIUS_API_KEYS"> & { heliusKeys: string[] };

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`invalid configuration: ${issues}`);
  }
  const { HELIUS_API_KEYS, ...rest } = parsed.data;
  if (rest.START_SLOT !== undefined && rest.START_SIGNATURE !== undefined) throw new Error("invalid configuration: set START_SLOT or START_SIGNATURE, not both");
  return { ...rest, heliusKeys: [...new Set(keysFrom(HELIUS_API_KEYS))] };
}
