import { Hono } from "hono";
import type { EndpointState } from "./chain";
import type { FollowStatus } from "./follow";

export interface HealthOptions {
  cluster: string;
  status: () => FollowStatus;
  /** False once the loop has ended. */
  running: () => boolean;
  endpoints: () => EndpointState[];
  maxLagSec: number;
  liveTimeoutSec: number;
  now?: () => number;
}

/**
 * `/health`: 200 while the indexer held the chain's finalized head less than `maxLagSec` ago,
 * with the cursors, the lag, the last error and the RPC endpoints (never their keys).
 * `/live`: 200 while the loop runs and keeps making progress or retrying.
 */
export function healthApp(o: HealthOptions): Hono {
  const now = o.now ?? Date.now;
  const app = new Hono();
  app.get("/health", (c) => {
    const s = o.status();
    const lagSec = s.syncedAt ? Math.max(0, Math.round((now() - s.syncedAt.getTime()) / 1000)) : null;
    const lagSlots = s.chainSlot !== null && s.syncedSlot !== null ? Math.max(0, s.chainSlot - s.syncedSlot) : null;
    const endpoints = o.endpoints();
    const ok = o.running() && lagSec !== null && lagSec < o.maxLagSec;
    // Why it is not ok, or what to fix, in words the status page shows.
    const alerts: Record<string, string> = {};
    if (!o.running()) alerts.stopped = "not following the chain";
    else if (lagSec === null) alerts.lag = "not caught up with the chain yet";
    else if (lagSec >= o.maxLagSec) alerts.lag = `${lagSec} s behind the chain`;
    if (s.unknownEvents > 0) alerts.decoder = `${s.unknownEvents} events no decoder knows: update the SDK`;
    if (s.truncatedTransactions > 0) alerts.logs = `${s.truncatedTransactions} transactions had truncated logs: some of their events are missing`;
    const keyed = endpoints.filter((e) => e.endpoint !== "public");
    if (keyed.length > 0 && keyed.every((e) => e.resting)) alerts.rpc = "every Helius key is resting; reading from the public endpoint";
    return c.json(
      {
        ok,
        alerts,
        cluster: o.cluster,
        chainSlot: s.chainSlot,
        syncedSlot: s.syncedSlot,
        lagSlots,
        lagSec,
        cursors: s.cursors,
        eventsStored: s.eventsStored,
        unknownEvents: s.unknownEvents,
        truncatedTransactions: s.truncatedTransactions,
        lastError: s.lastError ? { message: s.lastError, at: s.lastErrorAt?.toISOString() ?? null } : null,
        rpc: endpoints,
        startedAt: s.startedAt.toISOString(),
      },
      ok ? 200 : 503,
    );
  });
  app.get("/live", (c) => {
    const s = o.status();
    const alive = o.running() && now() - s.beat < o.liveTimeoutSec * 1000;
    return c.json({ ok: alive }, alive ? 200 : 503);
  });
  return app;
}
