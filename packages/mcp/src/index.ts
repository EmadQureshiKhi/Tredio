import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type Address, createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";
import { type Cluster, createRpc, keysFrom, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import { TredioApi } from "./api";
import { Chain, type Deployment } from "./chain";
import { NO_POLICY, parsePolicy, type Policy, SpendGuard, SpendLedger } from "./policy";
import { createServer } from "./server";
import type { TradingDeps } from "./trade";
import { createSender } from "./tx";
import { toUnits } from "./units";

export { ApiError, TredioApi } from "./api";
export { Chain, type Deployment, sessionBand } from "./chain";
export { ERRORS, type ProgramError, programError } from "./errors";
export { anchoredBuyTick, anchoredSellTick, fairUpUsdc, upProbabilityWad } from "@tredio/sdk";
export { isSpendingTool, type LedgerEntry, NO_POLICY, parsePolicy, type Policy, type PolicyCheck, PolicyRefusal, policyJson, SpendGuard, SpendLedger, SPENDING_TOOLS, TRADE_TOOLS, type TradeTool } from "./policy";
export { createServer, SERVER_NAME, SERVER_VERSION, type ServerDeps } from "./server";
export { registerTradeTools, type TradingDeps } from "./trade";
export { createSender, type TxSender } from "./tx";
export { fromUnits, toUnits } from "./units";
export { acceptsOf, payAndFetch, X402_NETWORK } from "./x402";
export { checkReviewBodies, reviewHash, trendAgainstReport, verifyIndex } from "./verify";

type Env = Record<string, string | undefined>;

/** The deployment file: `TREDIO_DEPLOYMENT_FILE`, or the repository's deployments/<cluster>.json. */
export function deploymentFromEnv(env: Env, cluster: Cluster): Deployment {
  const named = env.TREDIO_DEPLOYMENT_FILE?.trim();
  const file = named || fileURLToPath(new URL(`../../../deployments/${cluster}.json`, import.meta.url));
  if (!existsSync(file)) throw new Error(`no deployment file at ${file}; set TREDIO_DEPLOYMENT_FILE to Tredio's deployments/${cluster}.json`);
  const d = JSON.parse(readFileSync(file, "utf8")) as Deployment & { status?: string };
  if (d.status === "planned") throw new Error(`${file} is a plan, not a live deployment`);
  if ((d.cluster ?? cluster) !== cluster) throw new Error(`${file} is for ${d.cluster}, not ${cluster}`);
  if (d.programs?.tredio !== TREDIO_PROGRAM_ADDRESS) throw new Error(`${file} names program ${d.programs?.tredio}, but this client is built for ${TREDIO_PROGRAM_ADDRESS}`);
  return { ...d, cluster };
}

/** A keypair from a file path, or from the 64-byte JSON array itself. */
export async function keypairFrom(value: string, name: string): Promise<KeyPairSigner> {
  const v = value.trim();
  let text = v;
  if (!v.startsWith("[")) {
    const path = v.startsWith("~/") ? join(homedir(), v.slice(2)) : v;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      throw new Error(`could not read ${name} at ${path}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
    }
  }
  let bytes: number[];
  try {
    bytes = JSON.parse(text) as number[];
  } catch {
    throw new Error(`${name} is not a keypair file (a JSON array of 64 numbers)`);
  }
  if (!Array.isArray(bytes) || bytes.length !== 64) throw new Error(`${name} is not a keypair file (a JSON array of 64 numbers)`);
  return createKeyPairSignerFromBytes(Uint8Array.from(bytes));
}

/** The trading policy from `TREDIO_POLICY` (JSON) or the file `TREDIO_POLICY_FILE`; none allows nothing. */
function policyFromEnv(env: Env): { policy: Policy; dir: string | null } {
  const inline = env.TREDIO_POLICY?.trim();
  const file = env.TREDIO_POLICY_FILE?.trim();
  if (inline && file) throw new Error("set TREDIO_POLICY or TREDIO_POLICY_FILE, not both");
  if (!inline && !file) return { policy: NO_POLICY, dir: null };
  let text = inline ?? "";
  if (file) {
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      throw new Error(`could not read the trading policy ${file}: ${String((e as Error).message ?? e)}`);
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`the trading policy${file ? ` ${file}` : ""} is not valid JSON`);
  }
  return { policy: parsePolicy(json), dir: file ? dirname(resolve(file)) : null };
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Trading from env, or null when no session is configured. */
export async function tradingFromEnv(env: Env, chain: Chain, fetchImpl?: typeof fetch): Promise<TradingDeps | null> {
  const account = env.TREDIO_ACCOUNT?.trim();
  const key = env.TREDIO_SESSION_KEYPAIR?.trim();
  const { policy, dir } = policyFromEnv(env);
  if (Boolean(account) !== Boolean(key)) throw new Error("set both TREDIO_ACCOUNT and TREDIO_SESSION_KEYPAIR, or neither");
  if (!account || !key) {
    if (policy !== NO_POLICY) throw new Error("a trading policy is set but no session to trade with: set TREDIO_ACCOUNT and TREDIO_SESSION_KEYPAIR");
    return null;
  }
  if (!BASE58.test(account)) throw new Error("TREDIO_ACCOUNT is not a Solana address");
  const session = await keypairFrom(key, "TREDIO_SESSION_KEYPAIR");
  const sender = await createSender({ rpc: chain.rpc, session, sponsorUrl: env.TREDIO_SPONSOR_URL?.trim() || null, fetchImpl });
  const named = env.TREDIO_LEDGER_FILE?.trim() || policy.ledgerFile;
  const ledgerFile = named ? (isAbsolute(named) ? named : resolve(dir ?? process.cwd(), named)) : join(homedir(), ".tredio-mcp", `ledger-${chain.deployment.cluster}.json`);
  return { account: account as Address, session, sender, guard: new SpendGuard(policy, new SpendLedger(ledgerFile)) };
}

/**
 * The server as `tredio-mcp` runs it, configured from env:
 * - `SOLANA_CLUSTER` (devnet by default), `HELIUS_API_KEYS` (comma-separated, rotated within each
 *   key's limits), `SOLANA_RPC_URLS` (more endpoints, tried after them; the public endpoint last),
 *   `TREDIO_DEPLOYMENT_FILE` (the repository's deployments/<cluster>.json by default), and
 *   `TREDIO_API_URL` (optional: names, readings, history, reviews and x402 routes).
 * - Optional x402 purchases: `TREDIO_X402_KEYPAIR` (a wallet holding USDC), at most
 *   `TREDIO_X402_MAX_USDC` (default 0.05) per call.
 * - Optional trading: `TREDIO_ACCOUNT` (a trading account) and `TREDIO_SESSION_KEYPAIR` (a session
 *   key its owner granted), `TREDIO_SPONSOR_URL` (fee payer; else the session key pays), the policy
 *   in `TREDIO_POLICY` (JSON) or `TREDIO_POLICY_FILE`, and the ledger at `TREDIO_LEDGER_FILE`
 *   (default ~/.tredio-mcp/ledger-<cluster>.json).
 */
export async function serverFromEnv(env: Env, fetchImpl?: typeof fetch): Promise<McpServer> {
  const cluster = (env.SOLANA_CLUSTER?.trim() || "devnet") as Cluster;
  if (cluster !== "devnet" && cluster !== "mainnet") throw new Error("SOLANA_CLUSTER is devnet or mainnet");
  const deployment = deploymentFromEnv(env, cluster);
  const heliusKeys = keysFrom(env.HELIUS_API_KEYS);
  const extraUrls = keysFrom(env.SOLANA_RPC_URLS);
  const rpc = createRpc({ cluster, heliusKeys, extraUrls });
  const chain = new Chain(rpc, deployment);
  const x402Key = env.TREDIO_X402_KEYPAIR?.trim();
  const rpcUrl = heliusKeys[0] ? `https://${cluster}.helius-rpc.com/?api-key=${heliusKeys[0]}` : extraUrls[0] ?? (cluster === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com");
  return createServer({
    chain,
    api: env.TREDIO_API_URL?.trim() ? new TredioApi(env.TREDIO_API_URL.trim(), fetchImpl) : null,
    x402: x402Key ? { payer: await keypairFrom(x402Key, "TREDIO_X402_KEYPAIR"), maxAmount: toUnits(env.TREDIO_X402_MAX_USDC?.trim() || "0.05"), rpcUrl } : null,
    trading: await tradingFromEnv(env, chain, fetchImpl),
    fetchImpl,
  });
}
