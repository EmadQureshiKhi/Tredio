import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Cluster } from "@tredio/sdk";
import { z } from "zod";
import { isSolanaAddress } from "./api/solana-auth";
import { type Deployment, loadDeployment } from "./deployment";
import { parseServices, type ServiceProbe } from "./status";

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
/** An optional setting left empty in an env file counts as unset. */
const optional = <T extends z.ZodType>(inner: T) => z.preprocess((v) => (v === "" ? undefined : v), inner.optional());
/** A Solana address (base58, case-sensitive). */
export const address = z.string().refine(isSolanaAddress, "not a Solana address");
const addresses = z
  .string()
  .default("")
  .transform(list)
  .refine((a) => a.every(isSolanaAddress), "every entry must be a Solana address");

/**
 * An Ed25519 secret: a keypair file's path (absolute, `~/` or `./`), the file's 64-byte JSON array,
 * or a base58 secret. Paths are read at start; the contents never reach a log.
 */
export function readSecret(value: string): string {
  const v = value.trim();
  if (/^(\/|~\/|\.\.?\/)/.test(v)) return readFileSync(v.startsWith("~/") ? `${homedir()}${v.slice(1)}` : v, "utf8").trim();
  return v;
}

/** A key given as a file path (any length), or inline as its JSON array or base58 secret (32 characters or more). */
const keySource = z.string().refine((v) => /^(\/|~\/|\.\.?\/)/.test(v.trim()) || v.trim().length >= 32, "a keypair file's path, its JSON array or a base58 secret");

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.string().default("info"),
  DATABASE_URL: z.string().min(1),
  /** The indexer's database (it may be the same one) and schema; history endpoints are off without it. */
  INDEXER_DATABASE_URL: optional(z.string().min(1)),
  INDEXER_SCHEMA: z.string().regex(/^[a-z_][a-z0-9_]*$/).default("indexer"),
  /** Comma-separated app origins allowed by CORS. */
  FRONTEND_URL: z.string().default("http://localhost:3000"),
  /** Comma-separated website origins allowed by CORS, for the waitlist form only. */
  LANDING_URL: z.string().default("http://localhost:3004"),
  /**
   * Proxies in front of the backend that append to X-Forwarded-For (Caddy in front: 1). 0 trusts no
   * header and rate limits by the socket address; n takes the entry n positions from the right.
   */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),

  SOLANA_CLUSTER: z.enum(["devnet", "mainnet"]).default("devnet"),
  /** Helius API keys (comma-separated): requests spread over them within each key's limits, ahead of the public endpoint. */
  HELIUS_API_KEYS: z.string().default("").transform(list),
  /** Extra RPC endpoints (comma-separated), tried after the Helius keys and before the public endpoint. */
  SOLANA_RPC_URLS: z.string().default("").transform(list),
  /**
   * The read-only RPC relay (POST /v1/rpc, api/rpc-relay.ts) forwards through the keys above: units
   * it may use a day over every client (getProgramAccounts counts 10, other reads 1); 0 turns it off.
   */
  RPC_RELAY_UNITS_PER_DAY: z.coerce.number().int().min(0).default(100_000),
  /** A deployment file's JSON, to point at programs other than `deployments/<cluster>.json`. */
  DEPLOYMENT_JSON: optional(z.string()),

  /** Bearer token the oracle coordinator sends for candidates and measurements. */
  ORACLE_TOKEN: z.string().min(16),
  /** Signs session tokens; a random one per start when unset (sessions end on restart). */
  ADMIN_SESSION_SECRET: optional(z.string().min(32)),
  /** Wallet addresses allowed to use the admin API (signed requests), comma-separated. */
  ADMIN_WALLETS: addresses,

  ELFA_API_KEYS: z.string().default("").transform(list),
  ELFA_API_BASE: z.string().url().default("https://api.elfa.ai"),
  /** Elfa credit budgets; the monthly budget is paced across the days left. */
  ELFA_DAILY_CREDITS_PER_KEY: z.coerce.number().int().positive().default(100),
  ELFA_MONTHLY_CREDITS_PER_KEY: z.coerce.number().int().positive().default(950),
  /** Spend each key's month by this UTC day (YYYY-MM-DD) instead of the month's end: for a deployment that runs a shorter time. */
  ELFA_SPEND_BY: optional(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  /** Read usage from Elfa on start (one credit each) so budgets match Elfa's count. */
  ELFA_SYNC_USAGE: z.enum(["on", "off"]).default("off"),
  /** Elfa calls go out one at a time; after each, the next waits a random gap between these bounds. */
  ELFA_MIN_GAP_SEC: z.coerce.number().min(0).default(20),
  ELFA_MAX_GAP_SEC: z.coerce.number().min(0).default(90),
  /** A key rests about this long (plus or minus 30%) between its own uses. */
  ELFA_KEY_MIN_GAP_SEC: z.coerce.number().min(0).default(600),
  /** A key check goes one key at a time, a random gap between these bounds apart. */
  ELFA_CHECK_GAP_MIN_SEC: z.coerce.number().min(0).default(30),
  ELFA_CHECK_GAP_MAX_SEC: z.coerce.number().min(0).default(90),
  /** Each key's daily credits open hour by hour, with this many credits of slack. */
  ELFA_HOURLY_SLACK: z.coerce.number().int().min(0).default(2),
  /**
   * Proxy routes (http://user:pass@host:port), comma-separated: entry i carries Elfa key i only, and
   * every entry, paired with a key or not, is a fallback route for the keyless sources when they
   * refuse this server or do not answer (sources/proxy-pool.ts).
   */
  ELFA_PROXIES: z.string().default("").transform(list),
  /** The keyless fallback's monthly traffic through the routes, all sources together (0 turns it off). */
  PROXY_FALLBACK_MB_PER_MONTH: z.coerce.number().int().min(0).max(800).default(300),
  /** GDELT's share of that budget; the other sources split the rest (FALLBACK_WEIGHTS). */
  PROXY_FALLBACK_GDELT_SHARE: z.coerce.number().min(0).max(1).default(0.5),

  NANSEN_API_KEYS: z.string().default("").transform(list),
  NANSEN_API_BASE: z.string().url().default("https://api.nansen.ai"),
  /** Nansen's free plan tops up to 10 credits a day; a netflow call costs 5. */
  NANSEN_DAILY_CREDITS_PER_KEY: z.coerce.number().int().positive().default(10),
  NANSEN_CHAINS: z.string().default("all").transform(list),

  /** Wikimedia asks every client to identify itself. */
  WIKIMEDIA_USER_AGENT: z.string().default("TredioAttentionIndex/1.0 (https://tredio.bid; contact@tredio.bid)"),

  /**
   * The AI review. Claude through the Messages API when ANTHROPIC_API_KEY is set (its models first),
   * then any OpenAI-compatible chat-completions endpoint (Gemini's by default) when AI_API_KEY is.
   * Without either key the radar still runs and candidates wait for a reviewer without an AI review.
   */
  ANTHROPIC_API_KEY: optional(z.string().min(10)),
  /** Claude models tried in order, before the OpenAI-compatible ones. */
  ANTHROPIC_MODELS: z.string().default("claude-opus-5-5").transform(list),
  AI_API_BASE: z.string().url().default("https://generativelanguage.googleapis.com/v1beta/openai/"),
  AI_API_KEY: optional(z.string().min(10)),
  /** Models tried in order, the first that answers wins. */
  AI_MODELS: z.string().default("gemini-2.5-flash,gemini-2.5-flash-lite").transform(list),
  /** AI provider requests per UTC day, shared by the radar and pasted links (links may use half). */
  AI_DAILY_CALLS: z.coerce.number().int().positive().default(400),

  /** Radar cadence: Elfa trending tokens every run, narratives (5 credits) every NARRATIVES_EVERY runs. */
  RADAR_INTERVAL_SEC: z.coerce.number().int().positive().default(7200),
  NARRATIVES_EVERY: z.coerce.number().int().positive().default(6),
  /** Radar runs between Elfa trending-token calls (1 credit each); raise it when one free key must also feed the collector. */
  ELFA_TOKENS_EVERY: z.coerce.number().int().positive().default(1),
  /** AI confidence (0 to 1) at or above which a policy-clean candidate is approved without review. */
  AUTO_APPROVE_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.8),
  /** Collector cadence and the shortest refresh per source for each tracked trend. */
  COLLECT_INTERVAL_SEC: z.coerce.number().int().positive().default(60),
  ELFA_REFRESH_SEC: z.coerce.number().int().positive().default(7200),
  /** A GDELT reading counts for 12 hours (the SDK's SOURCE_MAX_AGE_SEC), so live trends refresh it every 4 hours. */
  GDELT_REFRESH_SEC: z.coerce.number().int().positive().default(14_400),
  /** Candidates (not yet listed) refresh GDELT less often than live trends. */
  GDELT_CANDIDATE_REFRESH_SEC: z.coerce.number().int().positive().default(28_800),
  NANSEN_REFRESH_SEC: z.coerce.number().int().positive().default(14400),
  WIKIPEDIA_REFRESH_SEC: z.coerce.number().int().positive().default(21600),
  /** Keyless sources: Bluesky mentions (one search per trend) and Hacker News mentions (up to three per trend). */
  BLUESKY_REFRESH_SEC: z.coerce.number().int().positive().default(1800),
  HN_REFRESH_SEC: z.coerce.number().int().positive().default(3600),

  /**
   * The Autopilot executor's session key (its address). An account grants it a session on chain,
   * limited to the trading actions Autopilot takes and a daily USDC cap; Autopilot is off without it.
   */
  AUTOPILOT_SESSION_KEY: optional(address),
  /** The Tredio bot's own trading account: admins run its rules. */
  AUTOPILOT_BOT_TRADING_ACCOUNT: optional(address),
  /** Backtest costs: the perp fee and a slippage allowance, basis points per fill. */
  BACKTEST_FEE_BPS: z.coerce.number().nonnegative().default(10),
  BACKTEST_SLIPPAGE_BPS: z.coerce.number().nonnegative().default(5),
  HISTORY_INTERVAL_SEC: z.coerce.number().int().positive().default(60),
  /** Smart-money inflow (USD, 24h) a crypto candidate needs before it is offered to the oracle; keep equal to the oracle's minConfirmNetflowUsd. */
  CRYPTO_CONFIRM_NETFLOW_USD: z.coerce.number().nonnegative().default(100_000),
  // Community picks (queue.ts communityPicks): accounts waiting on a candidate before it goes first, and how many at once.
  PICK_MIN_WATCHERS: z.coerce.number().int().positive().default(3),
  PICK_MAX: z.coerce.number().int().nonnegative().default(3),
  /** Live slots: the oracle's maxLiveTrends (a test keeps them equal). */
  MAX_LIVE_TRENDS: z.coerce.number().int().positive().default(24),
  /** Rotation (rotation.ts): a full board swaps a faded trend for a stronger approved candidate. */
  ROTATION: z.enum(["on", "off"]).default("on"),
  ROTATION_MIN_AGE_SEC: z.coerce.number().int().positive().default(36 * 3600),
  ROTATION_FADE_RATIO: z.coerce.number().gt(0).lt(1).default(0.6),
  // At least an hour past the stale window (loadConfig checks): the trend can retire only after it, so an earlier timeout would bring it back.
  ROTATION_TIMEOUT_SEC: z.coerce.number().int().positive().default(7 * 3600),
  ROTATION_LIST_GRACE_SEC: z.coerce.number().int().positive().default(20 * 60),
  // The registry's staleRetireWindow (6 h on devnet).
  ROTATION_STALE_WINDOW_SEC: z.coerce.number().int().positive().default(6 * 3600),
  ROTATION_COOLDOWN_SEC: z.coerce.number().int().nonnegative().default(3600),
  /** Web Push (VAPID). Generate with: bunx web-push generate-vapid-keys. Subject: a mailto: or https: contact. */
  VAPID_PUBLIC_KEY: optional(z.string().min(80)),
  VAPID_PRIVATE_KEY: optional(z.string().min(40)),
  VAPID_SUBJECT: optional(z.string().regex(/^(mailto:|https:\/\/)/)),
  /**
   * Signs the activation tickets the program requires before the sponsor pays for a new account
   * (the config's ticket signer is this key's address): a keypair file's path, its JSON array or a
   * base58 secret. Without it the API issues none.
   */
  ACTIVATION_TICKET_KEY: optional(keySource),
  /** Sign-up caps: tickets per client address (an IPv6 /64) per hour and per day, three times that per IPv6 /48, and for everyone per hour and per day. */
  ACTIVATION_TICKETS_PER_IP_PER_HOUR: z.coerce.number().int().positive().default(3),
  ACTIVATION_TICKETS_PER_IP_PER_DAY: z.coerce.number().int().positive().default(10),
  ACTIVATION_TICKETS_PER_HOUR: z.coerce.number().int().positive().default(30),
  ACTIVATION_TICKETS_PER_DAY: z.coerce.number().int().positive().default(150),
  /** Requests to the ticket route per client address per hour, issued or not (test runs raise it with the caps above). */
  ACTIVATION_TICKET_REQUESTS_PER_HOUR: z.coerce.number().int().positive().default(20),
  /**
   * The sign-up puzzle (src/activation/puzzle.ts): required (no new ticket without a solution),
   * optional (checked when sent, for a rollout while old pages are open) or off. Each sub-puzzle
   * needs SIGNUP_PUZZLE_BITS zero bits, plus one for each account the caller's network opened this
   * hour after its first three, up to SIGNUP_PUZZLE_MAX_EXTRA_BITS more; a challenge holds
   * SIGNUP_PUZZLE_COUNT of them. The defaults (about a million hashes) take a phone about a second.
   */
  SIGNUP_PUZZLE: z.enum(["required", "optional", "off"]).default("required"),
  SIGNUP_PUZZLE_BITS: z.coerce.number().int().min(0).max(24).default(16),
  SIGNUP_PUZZLE_COUNT: z.coerce.number().int().min(1).max(64).default(16),
  SIGNUP_PUZZLE_MAX_EXTRA_BITS: z.coerce.number().int().min(0).max(8).default(3),
  /**
   * Services the public status view checks: name=url pairs, comma-separated. Each may carry
   * |-separated flags for the admin system view: `optional` (its outage is a warning, not
   * critical) and `staleMin=<minutes>` (stalled after that long without work).
   */
  STATUS_SERVICES: z.string().default(""),
  /** Services only the admin system view checks, on top of STATUS_SERVICES (internal ones the public view must not name), with the same flags. */
  ADMIN_SERVICES: z.string().default(""),
  /** The oracle counts as stale after this long without a trend update. */
  ORACLE_STALE_SEC: z.coerce.number().int().positive().default(900),
  /**
   * The secret paid signals' weekly viewing keys derive from (64 hex characters); Autopilot holds the
   * same one to copy them. Signals are off without it (src/signals).
   */
  SIGNALS_SECRET: optional(z.string().regex(/^[0-9a-f]{64}$/, "64 hex characters")),
  /**
   * The key that commits each signal on chain in a Memo transaction (it pays the fee, about 5,000
   * lamports): a keypair file's path, its JSON array or a base58 secret. Signals are off without it.
   */
  SIGNALS_MEMO_KEY: optional(keySource),
  /**
   * The x402 facilitator: the sponsor service's x402 endpoint (`<sponsor URL>/x402`). The paid
   * routes are off without it. Prices are USDC units (6 decimals), paid to the deployment's treasury.
   */
  X402_FACILITATOR_URL: optional(z.string().url()),
  X402_PRICE: z.coerce.bigint().positive().default(10_000n),
  X402_BACKTEST_PRICE: z.coerce.bigint().positive().default(20_000n),
  /** Turn every background loop off (tests, one-off scripts). */
  BACKGROUND: z.enum(["on", "off"]).default("on"),
  /** Loops to leave off while BACKGROUND is on, comma-separated (for example radar,collector without source keys). */
  JOBS_OFF: z.string().default("").transform(list),
});

export type Config = Omit<z.infer<typeof schema>, "ACTIVATION_TICKET_KEY" | "SIGNALS_MEMO_KEY"> & {
  /** The secrets' contents, read from their files when a path was given. */
  ACTIVATION_TICKET_KEY: string | undefined;
  SIGNALS_MEMO_KEY: string | undefined;
  cluster: Cluster;
  deployment: Deployment;
  frontendOrigins: string[];
  landingOrigins: string[];
  /** What the admin system view probes: STATUS_SERVICES, then ADMIN_SERVICES, the first entry of each name winning. */
  systemServices: ServiceProbe[];
};

export const GLOBAL_PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] as const;

export function loadConfig(env: Record<string, string | undefined>, deploymentOf: (cluster: Cluster) => Deployment = loadDeployment): Config {
  const global = GLOBAL_PROXY_VARS.filter((v) => (env[v] ?? "").trim() !== "");
  if (global.length > 0) throw new Error(`${global.join(", ")} must be unset: proxies serve Elfa only, set per key in ELFA_PROXIES`);
  const parsed = schema.parse(env);
  if (parsed.ELFA_PROXIES.length > 0 && new URL(parsed.ELFA_API_BASE).hostname !== "api.elfa.ai") {
    throw new Error("ELFA_PROXIES carry requests to api.elfa.ai only; ELFA_API_BASE must point there");
  }
  const cluster = parsed.SOLANA_CLUSTER;
  const deployment = parsed.DEPLOYMENT_JSON ? (JSON.parse(parsed.DEPLOYMENT_JSON) as Deployment) : deploymentOf(cluster);
  // #mainnet: the sponsor opens accounts only with a ticket from this API, so without the key nobody could sign up gas-free.
  if (cluster === "mainnet" && !parsed.ACTIVATION_TICKET_KEY) throw new Error("mainnet needs ACTIVATION_TICKET_KEY: the sponsor opens accounts only with an activation ticket");
  // The registry retires a trend rotating out a stale window after its last update, which can fall just after the rotation started.
  if (parsed.ROTATION_TIMEOUT_SEC < parsed.ROTATION_STALE_WINDOW_SEC + 3600) throw new Error("ROTATION_TIMEOUT_SEC must be at least an hour longer than ROTATION_STALE_WINDOW_SEC");
  const systemServices = [...parseServices(parsed.STATUS_SERVICES), ...parseServices(parsed.ADMIN_SERVICES)].filter((s, i, all) => all.findIndex((x) => x.name === s.name) === i);
  return {
    ...parsed,
    ACTIVATION_TICKET_KEY: parsed.ACTIVATION_TICKET_KEY ? readSecret(parsed.ACTIVATION_TICKET_KEY) : undefined,
    SIGNALS_MEMO_KEY: parsed.SIGNALS_MEMO_KEY ? readSecret(parsed.SIGNALS_MEMO_KEY) : undefined,
    cluster,
    deployment,
    frontendOrigins: list(parsed.FRONTEND_URL),
    landingOrigins: list(parsed.LANDING_URL),
    systemServices,
  };
}
