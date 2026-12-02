// The keeper service: a scan every SCAN_INTERVAL_SEC (one at a time), and /health with the last
// scan, recent sends and the keeper's balance.
import { createRpc, Identifiers, loadKeypair, pdas, send, tredio } from "@tredio/sdk";
import { Hono } from "hono";
import { loadConfig } from "./config";
import { Executor } from "./executor";
import { plan } from "./plan";
import { snapshot } from "./snapshot";

const STARTED_AT = Math.floor(Date.now() / 1000);
const cfg = loadConfig(process.env);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "keeper", msg, ...fields }));
const rpc = createRpc({ cluster: cfg.SOLANA_CLUSTER, heliusKeys: cfg.heliusKeys, extraUrls: cfg.rpcUrls, log: (m, f) => log(f, m) });
const keeper = await loadKeypair(cfg.KEEPER_KEYPAIR);
const keeperAccount = await pdas.walletAccount(keeper.address);
// The keeper's own trading account receives liquidation rewards.
if (!(await tredio.fetchMaybeTradingAccount(rpc, keeperAccount)).exists) {
  await send(rpc, keeper, [await tredio.getOpenWalletAccountInstructionAsync({ wallet: keeper, payer: keeper, ticketExpires: 0n })]);
  log({ account: keeperAccount }, "opened the keeper's trading account");
}
const ids = new Identifiers(rpc);
const executor = new Executor(rpc, keeper, keeperAccount, cfg.registry, cfg.CONCURRENCY, log);
let last: { at: number; actions: number; error: string | null } | null = null;
let stopped = false;

void (async () => {
  while (!stopped) {
    const started = Date.now();
    try {
      const s = await snapshot(rpc, cfg.registry, ids);
      const actions = plan(s, { windows: cfg.windows, coins: cfg.COINS === "true", settleDelaySec: cfg.SETTLE_DELAY_SEC });
      await executor.run(actions);
      last = { at: Math.floor(Date.now() / 1000), actions: actions.length, error: null };
    } catch (e) {
      last = { at: Math.floor(Date.now() / 1000), actions: 0, error: (e as Error).message.slice(0, 300) };
      log({ err: last.error }, "scan failed");
    }
    await Bun.sleep(Math.max(1000, cfg.SCAN_INTERVAL_SEC * 1000 - (Date.now() - started)));
  }
})();

const app = new Hono();
app.get("/live", (c) => c.json({ live: true }));
app.get("/health", async (c) => {
  const sol = await rpc.getBalance(keeper.address).send().then((r) => Number(r.value) / 1e9).catch(() => null);
  const funded = sol !== null && sol >= cfg.MIN_BALANCE_SOL;
  const recent = last !== null && Date.now() / 1000 - last.at < cfg.SCAN_INTERVAL_SEC * 5;
  const alerts: Record<string, string> = {};
  if (!funded) alerts.balance = `keeper below ${cfg.MIN_BALANCE_SOL} SOL`;
  if (last?.error) alerts.scan = last.error;
  const ok = funded && recent && !last?.error;
  return c.json({ ok, service: "keeper", startedAt: STARTED_AT, keeper: { address: keeper.address, account: keeperAccount, sol }, alerts, lastWorkAt: last?.at ?? null, lastScan: last, sent: executor.sent, failed: executor.failed, recent: executor.recent.slice(0, 20) }, ok ? 200 : 503);
});
const server = Bun.serve({ port: cfg.PORT, fetch: app.fetch });
log({ port: server.port, cluster: cfg.SOLANA_CLUSTER, keeper: keeper.address, windows: cfg.windows }, "keeper listening");
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopped = true;
    server.stop();
    process.exit(0);
  });
}
