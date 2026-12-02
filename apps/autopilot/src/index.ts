import type { Address } from "@solana/kit";
import { createRpc, loadKeypair } from "@tredio/sdk";
import { SolanaChain } from "./chain";
import { loadConfig, redact } from "./config";
import { accountLeaders, Copier } from "./copier";
import { connect, ExecutorDb } from "./db";
import { Executor } from "./executor";
import { healthApp } from "./health";
import { jsonLog } from "./log";
import { Sender } from "./send";
import { signalLeaders, withoutSignals } from "./signals";

const cfg = loadConfig(process.env);
const log = jsonLog("autopilot");
const rpc = createRpc({ cluster: cfg.SOLANA_CLUSTER, heliusKeys: cfg.heliusKeys, extraUrls: cfg.rpcUrls, log: (msg, fields) => log.warn(fields, redact(msg)) });
const sql = connect(cfg.DATABASE_URL, { schema: cfg.DATABASE_SCHEMA });
const db = new ExecutorDb(sql);
const executorKey = cfg.AUTOPILOT_SESSION_KEYPAIR ? await loadKeypair(cfg.AUTOPILOT_SESSION_KEYPAIR) : null;
const botKey = cfg.bot ? await loadKeypair(cfg.bot.keypair) : null;
const feePayer = cfg.AUTOPILOT_FEE_PAYER_KEYPAIR ? await loadKeypair(cfg.AUTOPILOT_FEE_PAYER_KEYPAIR) : null;
const sender = new Sender(rpc, { sponsorUrl: cfg.AUTOPILOT_SPONSOR_URL ?? null, feePayer, priorityFee: cfg.PRIORITY_FEE, log: (f, m) => log.warn(f, m) });
const chain = new SolanaChain({ rpc, sender, registry: cfg.deployment.accounts.registry, signers: { ...(executorKey ? { executor: executorKey } : {}), ...(botKey ? { bot: botKey } : {}) } });

let copier: Copier | null = null;
const executor = new Executor(
  db,
  chain,
  { openSlippageBps: cfg.OPEN_SLIPPAGE_BPS, maxConsecutiveFailures: cfg.MAX_CONSECUTIVE_FAILURES, maxAttempts: cfg.MAX_ATTEMPTS, killEnv: cfg.KILL_SWITCH !== undefined, netflowMaxAgeSec: cfg.NETFLOW_MAX_AGE_SEC },
  log,
  async (ctx) => copier?.tick(ctx),
);
// Leaders: trading accounts from the chain; paid signal channels too when this executor holds the API's SIGNALS_SECRET.
const accounts = accountLeaders(chain);
const leaders = cfg.SIGNALS_SECRET ? signalLeaders({ sql, secret: new Uint8Array(Buffer.from(cfg.SIGNALS_SECRET, "hex")), others: accounts, log }) : withoutSignals(accounts);
copier = new Copier(db, executor, leaders, log);

const server = Bun.serve({
  port: cfg.PORT,
  fetch: healthApp({
    startedAt: Math.floor(Date.now() / 1000),
    status: () => executor.status,
    stats: (nowSec) => db.stats(nowSec),
    cluster: cfg.SOLANA_CLUSTER,
    tickSec: cfg.TICK_SEC,
    sessionKey: executorKey?.address ?? null,
    sponsorUrl: cfg.AUTOPILOT_SPONSOR_URL ?? null,
    sends: () => sender.stats,
    bot: async () => {
      if (!cfg.bot || !botKey) return null;
      const account = await chain.account(cfg.bot.account);
      return { account: cfg.bot.account, sessionKey: botKey.address, expiresAt: account?.sessions.find((s) => s.key === botKey.address)?.expires ?? null };
    },
    feePayer: async () => (feePayer ? { address: feePayer.address, balanceSol: Number((await rpc.getBalance(feePayer.address as Address).send()).value) / 1e9 } : null),
  }).fetch,
});
const [schema] = await sql<{ s: string }[]>`SELECT current_schema() AS s`;
log.info(
  {
    port: server.port,
    cluster: cfg.SOLANA_CLUSTER,
    schema: schema?.s ?? null,
    // The backend's AUTOPILOT_SESSION_KEY must be this address, so accounts grant this executor.
    sessionKey: executorKey?.address ?? null,
    bot: cfg.bot && botKey ? { account: cfg.bot.account, sessionKey: botKey.address } : null,
    sponsor: cfg.AUTOPILOT_SPONSOR_URL ?? null,
    feePayer: feePayer?.address ?? null,
  },
  executorKey ? "autopilot listening; the backend's AUTOPILOT_SESSION_KEY must be sessionKey" : "autopilot listening without a session key: only the bot trades",
);

let running = false;
async function loop() {
  if (running) return;
  running = true;
  try {
    await executor.tick();
  } catch (e) {
    log.error({ err: redact(e instanceof Error ? e.message : String(e)), failingTicks: executor.status.failingTicks }, "tick failed");
  } finally {
    running = false;
  }
}
const timer = setInterval(loop, cfg.TICK_SEC * 1000);
void loop();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    log.info({ signal }, "stopping");
    clearInterval(timer);
    server.stop();
    await sql.end({ timeout: 5 });
    process.exit(0);
  });
}
