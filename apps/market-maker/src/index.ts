// The market maker service: opens and labels the house account, funds it on devnet, runs a quoting
// cycle every CYCLE_SEC (one at a time), and serves /live and /health.
import type { KeyPairSigner } from "@solana/kit";
import { createRpc, loadKeypair, tredio } from "@tredio/sdk";
import { Hono } from "hono";
import { explain, loadConfig } from "./config";
import { Engine } from "./engine";
import { ensureFunding, ensureHouse } from "./house";

const STARTED_AT = Math.floor(Date.now() / 1000);
const cfg = loadConfig(process.env);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "market-maker", msg, ...fields }));
const rpc = createRpc({ cluster: cfg.SOLANA_CLUSTER, heliusKeys: cfg.heliusKeys, extraUrls: cfg.rpcUrls, log: (m, f) => log(f, m) });
const wallet = await loadKeypair(cfg.MM_KEYPAIR);
const faucetAdmin = cfg.FAUCET_ADMIN_KEYPAIR ? await loadKeypair(cfg.FAUCET_ADMIN_KEYPAIR) : null;
const labelAdminPath = cfg.LABEL_ADMIN_KEYPAIR ?? cfg.FAUCET_ADMIN_KEYPAIR;
const labelAdmin: KeyPairSigner | null = labelAdminPath ? await loadKeypair(labelAdminPath) : null;
const target = BigInt(Math.round(cfg.TARGET_USDC * 1e6));

const { account } = await ensureHouse(rpc, wallet, labelAdmin, log);
const fund = async () => {
  // #mainnet: the house is funded with real USDC by hand; only devnet mints test USDC.
  if (cfg.SOLANA_CLUSTER !== "devnet" || !faucetAdmin) return;
  await ensureFunding(rpc, wallet, faucetAdmin, account, cfg.usdcMint, target, log).catch((e) => log({ err: explain(e) }, "funding failed"));
};
await fund();

const engine = new Engine(
  rpc,
  wallet,
  account,
  cfg.registry,
  {
    quote: cfg.quote,
    maxSeries: cfg.MAX_SERIES,
    setsPerSeries: cfg.SETS_PER_SERIES,
    maxBidUsdcPerSeries: cfg.MAX_BID_USDC_PER_SERIES,
    requoteTicks: cfg.REQUOTE_TICKS,
    stopBeforeExpirySec: cfg.STOP_BEFORE_EXPIRY_SEC,
    collectMin: cfg.COLLECT_MIN,
    recycleLookbackSec: cfg.RECYCLE_LOOKBACK_SEC,
  },
  log,
);

let stopped = false;
let cycles = 0;
let lastError: string | null = null;
const loop = (async () => {
  while (!stopped) {
    const started = Date.now();
    try {
      if (cycles % cfg.RECYCLE_EVERY === 0) {
        await engine.recycle();
        await fund();
      }
      await engine.cycle();
      lastError = null;
    } catch (e) {
      lastError = explain(e);
      log({ err: lastError }, "cycle failed");
    }
    cycles++;
    if (engine.lastCycle?.idle && cycles % 4 === 1) log({ idle: engine.lastCycle.idle }, "idle");
    const wait = Math.max(1000, cfg.CYCLE_SEC * 1000 - (Date.now() - started));
    for (let t = 0; t < wait && !stopped; t += 500) await Bun.sleep(500);
  }
})();

const app = new Hono();
app.get("/live", (c) => c.json({ live: true }));
app.get("/health", async (c) => {
  const [sol, acct] = await Promise.all([
    rpc.getBalance(wallet.address).send().then((r) => Number(r.value) / 1e9).catch(() => null),
    tredio.fetchMaybeTradingAccount(rpc, account).catch(() => null),
  ]);
  const usdc = acct?.exists ? Number(acct.data.usdc) / 1e6 : null;
  const label = acct?.exists ? acct.data.label : null;
  const now = Math.floor(Date.now() / 1000);
  const recent = engine.lastCycle !== null && now - engine.lastCycle.at < cfg.CYCLE_SEC * 5;
  const alerts: Record<string, string> = {};
  if (sol === null || sol < cfg.MIN_BALANCE_SOL) alerts.balance = `house wallet below ${cfg.MIN_BALANCE_SOL} SOL`;
  if (usdc !== null && usdc < cfg.TARGET_USDC / 4) alerts.usdc = `house account below ${cfg.TARGET_USDC / 4} USDC`;
  if (label !== 1) alerts.label = "the house account is not labelled as house";
  if (lastError) alerts.cycle = lastError;
  if (!recent) alerts.stalled = "no quoting cycle finished recently";
  const ok = Object.keys(alerts).length === 0;
  return c.json(
    {
      ok,
      service: "market-maker",
      startedAt: STARTED_AT,
      house: { wallet: wallet.address, account, label, sol, usdc },
      alerts,
      idle: engine.lastCycle?.idle ?? null,
      lastCycle: engine.lastCycle,
      openOrders: engine.lastCycle?.openOrders ?? null,
      quotes: engine.quotes,
      sent: engine.sentCount,
      failed: engine.failedCount,
      errors: engine.errors.slice(0, 10),
      recent: engine.recent.slice(0, 20),
    },
    ok ? 200 : 503,
  );
});
const server = Bun.serve({ port: cfg.PORT, fetch: app.fetch });
log({ port: server.port, cluster: cfg.SOLANA_CLUSTER, wallet: wallet.address, account }, "market maker listening");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (stopped) return;
    stopped = true;
    await loop;
    if (cfg.CANCEL_ON_EXIT === "true") await engine.pullAll().catch((e) => log({ err: explain(e) }, "pulling quotes failed"));
    server.stop();
    process.exit(0);
  });
}
