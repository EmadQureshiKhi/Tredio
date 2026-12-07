// The oracle coordinator service: a run every RUN_INTERVAL_SEC, and /health with each signer's
// last answer, the submitter's balance and the last run.
import { createRpc, Identifiers, loadKeypair, METHOD, WIDE_SCALE } from "@tredio/sdk";
import { Hono } from "hono";
import { loadConfig } from "./config";
import { Oracle } from "./oracle";

const STARTED_AT = Math.floor(Date.now() / 1000);
const cfg = loadConfig(process.env);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "oracle", msg, ...fields }));
const rpc = createRpc({ cluster: cfg.SOLANA_CLUSTER, heliusKeys: cfg.heliusKeys, extraUrls: cfg.rpcUrls, log: (msg, f) => log(f, msg) });
const submitter = await loadKeypair(cfg.SUBMITTER_KEYPAIR);
const oracle = new Oracle(
  rpc,
  submitter,
  cfg.registry,
  new Identifiers(rpc),
  {
    backendUrl: cfg.BACKEND_URL,
    backendToken: cfg.BACKEND_TOKEN,
    maxSamplesPerRun: cfg.MAX_SAMPLES_PER_RUN,
    maxCandidatesPerRun: cfg.MAX_CANDIDATES_PER_RUN,
    maxLiveTrends: cfg.MAX_LIVE_TRENDS,
    heartbeatSec: cfg.HEARTBEAT_SEC,
    deviationBps: cfg.DEVIATION_BPS,
    minCreateIndexPoints: cfg.MIN_CREATE_INDEX_POINTS,
    method: METHOD,
    signerUrls: cfg.signerUrls,
    signerToken: cfg.SIGNER_TOKEN,
    primaryUrls: cfg.primaryUrls,
    enclaveUrls: cfg.enclaveUrls,
    rotationSec: cfg.SIGNER_ROTATION_SEC,
    hedgeMs: cfg.SIGNER_HEDGE_MS,
  },
  fetch,
  log,
);

let stopped = false;
void (async () => {
  while (!stopped) {
    const started = Date.now();
    try {
      await oracle.run();
    } catch (e) {
      oracle.lastError = e instanceof Error ? e.message.slice(0, 300) : String(e);
      log({ err: oracle.lastError }, "run failed");
    }
    await Bun.sleep(Math.max(1000, cfg.RUN_INTERVAL_SEC * 1000 - (Date.now() - started)));
  }
})();

/** Past this with live trends and nothing landed, the oracle is not ready: the registry's staleness limit (900 s). */
const STALE_ALERT_SEC = 900;
const app = new Hono();
app.get("/live", (c) => c.json({ live: true }));
app.get("/health", async (c) => {
  const lamports = await rpc.getBalance(submitter.address).send().then((r) => Number(r.value)).catch(() => null);
  const sol = lamports === null ? null : lamports / 1e9;
  const funded = sol !== null && sol >= cfg.MIN_BALANCE_SOL;
  const r = oracle.lastRun;
  const recent = r !== null && Date.now() / 1000 - r.at < cfg.RUN_INTERVAL_SEC * 5;
  // Every configured signer, its key as its /health names it, and its last answer (a standby is asked only in a primary's place).
  const signers = cfg.signerUrls.map((url) => ({ url, address: oracle.signerInfo.get(url)?.address ?? null, ...(oracle.signerState.get(url) ?? { ok: null, reason: null, at: null, role: null }) }));
  const alerts: Record<string, string> = {};
  if (!funded) alerts.balance = `submitter below ${cfg.MIN_BALANCE_SOL} SOL`;
  // The chain's threshold, not a fixed number: below it nothing lands.
  const last = oracle.lastProposal;
  if (last && last.signatures < last.threshold) alerts.signers = `${last.signatures} of the ${last.asked.length} signers asked signed the last proposal; a report needs ${last.threshold}`;
  // Live trends get a report at least every heartbeat, so a long silence means reports stopped landing.
  const nowSec = Date.now() / 1000;
  const silentFor = oracle.lastLandedAt === null ? nowSec - STARTED_AT : nowSec - oracle.lastLandedAt;
  const silent = oracle.liveTrends > 0 && silentFor > STALE_ALERT_SEC;
  if (silent) alerts.reports = `no report has landed for ${Math.round(silentFor / 60)} minutes`;
  const ok = funded && recent && !silent;
  return c.json(
    {
      ok,
      service: "oracle",
      cluster: cfg.SOLANA_CLUSTER,
      startedAt: STARTED_AT,
      submitter: { address: submitter.address, sol },
      signers,
      // Hosts asked first slide by one each turn (null: SIGNER_PRIMARY_URLS or SIGNER_ROTATION_SEC=0 fixes them).
      signerRotationSec: oracle.rotating ? cfg.SIGNER_ROTATION_SEC : null,
      // Trends listed from this time on are measured on the wider scale; every signer's /health names it too.
      wideScaleFromSec: WIDE_SCALE.fromSec,
      lastProposal: last,
      alerts,
      lastError: oracle.lastError,
      lastWorkAt: r?.at ?? null,
      lastLandedAt: oracle.lastLandedAt,
      lastRun: r,
    },
    ok ? 200 : 503,
  );
});
const server = Bun.serve({ port: cfg.PORT, fetch: app.fetch });
log({ port: server.port, cluster: cfg.SOLANA_CLUSTER, submitter: submitter.address, signers: cfg.signerUrls.length }, "oracle listening");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopped = true;
    server.stop();
    process.exit(0);
  });
}
