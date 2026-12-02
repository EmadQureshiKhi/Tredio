/**
 * Derived tables: each stored event updates them through the handler for its program and name.
 * Handlers run only for events stored for the first time (or replayed by a resync into empty
 * tables), so increments never apply twice.
 */
import type { Tx } from "../db";
import type { ChainEvent } from "../extract";
import type { Log } from "../log";
import { accountHandlers, faucetHandlers } from "./accounts";
import { bookHandlers } from "./book";
import { coinHandlers } from "./coins";
import type { Ctx } from "./context";
import { perpsHandlers } from "./perps";
import { registryHandlers } from "./registry";
import { seriesHandlers } from "./series";

type AnyHandler = (c: Ctx, d: never) => Promise<void>;

export const HANDLERS: Record<ChainEvent["program"], Record<string, AnyHandler>> = {
  tredio: { ...registryHandlers, ...seriesHandlers, ...bookHandlers, ...perpsHandlers, ...coinHandlers, ...accountHandlers } as Record<string, AnyHandler>,
  faucet: { ...faucetHandlers } as Record<string, AnyHandler>,
};

export interface ApplyStats {
  applied: number;
  skipped: number;
}

/**
 * Applies `events` (in chain order) to the derived tables inside `tx`. With `isolate`, each
 * event runs in a savepoint and one that fails is logged and skipped, so a single bad event can
 * never stop the rest (the ingest loop retries a failing chunk this way, and rebuilds always run
 * so).
 */
export async function applyEvents(tx: Tx, events: ChainEvent[], log: Log, isolate = false): Promise<ApplyStats> {
  const stats: ApplyStats = { applied: 0, skipped: 0 };
  const byTx = new Map<string, ChainEvent[]>();
  for (const e of events) {
    const k = `${e.program}:${e.signature}`;
    const list = byTx.get(k);
    if (list) list.push(e);
    else byTx.set(k, [e]);
  }
  for (const e of events) {
    const h = HANDLERS[e.program][e.name];
    if (!h) continue;
    const siblings = byTx.get(`${e.program}:${e.signature}`)!;
    const at = e.blockTime ?? new Date(0);
    if (!isolate) {
      await h({ tx, e, at, siblings, log }, e.data as never);
      stats.applied++;
      continue;
    }
    try {
      await tx.savepoint((sp) => h({ tx: sp, e, at, siblings, log }, e.data as never));
      stats.applied++;
    } catch (err) {
      if (!deterministic(err)) throw err;
      stats.skipped++;
      log.error("event skipped: its handler failed", {
        slot: e.slot,
        signature: e.signature,
        event: e.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return stats;
}

/**
 * True for failures that would repeat on every retry: JS errors in a handler and Postgres data,
 * integrity and statement errors (SQLSTATE classes 22, 23, 42). Connection losses, timeouts and
 * serialization failures are not, so the chunk is retried as a whole instead.
 */
function deterministic(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  if (typeof code !== "string") return err instanceof Error;
  return /^(22|23|42)[0-9A-Z]{3}$/.test(code);
}
