// The fleet refill service: a check every CHECK_INTERVAL_SEC, /health with the treasury, every
// target and the refills, and /live.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRpc, loadKeypair } from "@tredio/sdk";
import { Hono } from "hono";
import { loadConfig } from "./config";
import type { TargetMemory } from "./plan";
import { lamports } from "./targets";
import { solanaChain, TopUp } from "./topup";

/** When this process started (unix seconds): the status page shows a recent restart. */
const STARTED_AT = Math.floor(Date.now() / 1000);

const cfg = loadConfig(process.env);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "topup", msg, ...fields }));
const rpc = createRpc({ cluster: cfg.SOLANA_CLUSTER, heliusKeys: cfg.heliusKeys, extraUrls: cfg.rpcUrls, log: (m, f) => log(f, m) });
const treasury = await loadKeypair(cfg.TREASURY_KEYPAIR);
const store = {
  load: (): Record<string, TargetMemory> => (existsSync(cfg.STATE_FILE) ? (JSON.parse(readFileSync(cfg.STATE_FILE, "utf8")) as Record<string, TargetMemory>) : {}),
  save: (m: Record<string, TargetMemory>) => {
    writeFileSync(`${cfg.STATE_FILE}.tmp`, JSON.stringify(m));
    renameSync(`${cfg.STATE_FILE}.tmp`, cfg.STATE_FILE);
  },
};
const topup = new TopUp(
  solanaChain(rpc, treasury),
  treasury.address,
  cfg.targets,
  { floor: cfg.TREASURY_FLOOR_SOL, low: cfg.TREASURY_LOW_SOL, cooldownMs: cfg.COOLDOWN_SEC * 1000, dailyCap: cfg.DAILY_CAP_SOL, dryRun: cfg.DRY_RUN === "on" },
  store,
  log,
);

let stopped = false;
void (async () => {
  while (!stopped) {
    await topup.check();
    await Bun.sleep(cfg.CHECK_INTERVAL_SEC * 1000);
  }
})();

const toSol = (v: string | null) => (v === null ? null : Number(v));
const app = new Hono();
app.get("/live", (c) => c.json({ live: true }));
app.get("/health", (c) => {
  const r = topup.report();
  const checked = topup.lastCheck !== null && topup.lastCheck.error === null && Date.now() / 1000 - topup.lastCheck.at < cfg.CHECK_INTERVAL_SEC * 5;
  const failing = r.targets.filter((t) => t.state === "failing");
  const alerts: Record<string, string> = {};
  if (r.treasury.low) alerts.treasury = `the treasury holds ${r.treasury.balance} SOL; refill ${treasury.address}`;
  for (const t of failing) alerts[t.name] = "refills are failing";
  const ok = checked && failing.length === 0;
  return c.json(
    {
      ok,
      service: "topup",
      cluster: cfg.SOLANA_CLUSTER,
      startedAt: STARTED_AT,
      dryRun: cfg.DRY_RUN === "on",
      ...r,
      // Every key this service watches, in the shape the status views read.
      wallets: [
        { label: "treasury", address: treasury.address, sol: toSol(r.treasury.balance), min: Number(cfg.TREASURY_LOW_SOL) / 1e9 },
        ...r.targets.map((t) => ({ label: t.name, address: t.address, sol: toSol(t.balance), min: Number(lamports(t.min)) / 1e9 })),
      ],
      alerts,
      lastError: topup.lastCheck?.error ?? null,
      lastWorkAt: topup.lastCheck?.at ?? null,
      facts: [
        ...(topup.lastCheck ? [{ label: "Last check", at: topup.lastCheck.at }] : []),
        { label: "Treasury", value: `${r.treasury.balance ?? "?"} SOL`, tone: r.treasury.low ? "bad" : "ok" },
        ...(r.treasury.runwayDays !== null ? [{ label: "Runway", value: `${r.treasury.runwayDays.toFixed(1)} days`, tone: r.treasury.runwayDays < 7 ? "warn" : undefined }] : []),
        ...(cfg.DRY_RUN === "on" ? [{ label: "Dry run", value: "on", tone: "warn" }] : []),
      ],
      flags: cfg.DRY_RUN === "on" ? ["dry run"] : [],
    },
    ok ? 200 : 503,
  );
});
const server = Bun.serve({ port: cfg.PORT, fetch: app.fetch });
log({ port: server.port, cluster: cfg.SOLANA_CLUSTER, treasury: treasury.address, targets: topup.targets.map((t) => t.name) }, "fleet refill listening");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopped = true;
    server.stop();
    process.exit(0);
  });
}
