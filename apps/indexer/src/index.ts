/** Tredio indexer: follows the Tredio programs on Solana into Postgres and serves /health and /live. */
import { RpcChain } from "./chain";
import { Follower } from "./follow";
import { healthApp } from "./health";
import { createLog, errorText } from "./log";
import { type Runtime, setup } from "./setup";

let rt: Runtime;
try {
  rt = await setup();
} catch (e) {
  createLog().error("indexer cannot start", { error: errorText(e) });
  process.exit(1);
}
const { cfg, log, sql, programs, redact } = rt;
const stop = new AbortController();

let follower: Follower | null = null;
const chain = new RpcChain({
  cluster: cfg.SOLANA_CLUSTER,
  heliusKeys: cfg.heliusKeys,
  log,
  redact,
  signal: stop.signal,
  onAttempt: () => follower?.beat(),
  onError: (message) => follower?.fail(message),
});
follower = new Follower({
  sql,
  chain,
  programs,
  log,
  signal: stop.signal,
  pollMs: cfg.POLL_MS,
  concurrency: cfg.FETCH_CONCURRENCY,
  chunkSize: cfg.CHUNK_SIZE,
  startSlot: cfg.START_SLOT,
  startSignature: cfg.START_SIGNATURE,
  redact,
});
const feed = follower;

let running = true;
const server = Bun.serve({
  port: cfg.PORT,
  fetch: healthApp({
    cluster: cfg.SOLANA_CLUSTER,
    status: () => feed.status,
    running: () => running,
    endpoints: () => chain.endpoints(),
    maxLagSec: cfg.MAX_LAG_SEC,
    liveTimeoutSec: cfg.LIVE_TIMEOUT_SEC,
  }).fetch,
});
log.info("indexer up", {
  cluster: cfg.SOLANA_CLUSTER,
  schema: cfg.INDEXER_SCHEMA,
  programs: Object.fromEntries(programs.map((p) => [p.name, p.id])),
  heliusKeys: cfg.heliusKeys.length,
  startSlot: cfg.START_SLOT ?? null,
  port: server.port,
});

let exitCode = 0;
const shutdown = (signal: string) => {
  if (stop.signal.aborted) return;
  log.info("stopping", { signal });
  stop.abort();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

try {
  await feed.run();
} catch (e) {
  exitCode = 1;
  log.error("indexer stopped", { error: redact(errorText(e)) });
} finally {
  running = false;
  server.stop(true);
  await rt.release();
  await sql.end({ timeout: 5 });
}
process.exit(exitCode);
