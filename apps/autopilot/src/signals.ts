import { type Holding, identityOfLeader, openSignal, type Signal, signalHoldings, viewingKey } from "@tredio/autopilot";
import type { LeaderSource } from "./copier";
import type { Sql } from "./db";
import type { Log } from "./log";

/**
 * Signal channels as copy-trading leaders. A follow whose leader is `signals:<identity>` copies a
 * leader's paid signals instead of a trader's account: the executor opens the leader's sealed
 * signals with the weekly viewing keys (it derives them from the same SIGNALS_SECRET the API sells
 * them from) and adds them up into positions per trend with `signalHoldings`, which the copier diffs
 * like any leader's. Each signal carries the index when the API took it, so copies are held to that
 * index within the follow's slippage.
 *
 * Only followers whose early access is active have their follow active: the API refuses the follow
 * without access and pauses it when access ends.
 */

/** How far back signals count towards a leader's positions: an opening older than this without a close lapses, and its copies close. */
export const SIGNAL_LOOKBACK_SEC = 30 * 86_400;

interface SealedRow {
  commitment: string;
  epoch: number;
  iv: string;
  ciphertext: string;
}

/**
 * A LeaderSource for signal channels, on top of `others` for every other leader. Signals that do not
 * open (a wrong key or a commitment that does not match) are left out and logged once; hidden
 * signals (moderation) are left out too.
 */
export function signalLeaders(o: { sql: Sql; secret: Uint8Array; others: LeaderSource; now?: () => number; log?: Log }): LeaderSource {
  const now = o.now ?? Date.now;
  const keys = new Map<string, string>();
  const broken = new Set<string>();
  const keyFor = async (identity: string, epoch: number) => {
    const id = `${identity}:${epoch}`;
    let k = keys.get(id);
    if (!k) {
      k = await viewingKey(o.secret, identity, epoch);
      keys.set(id, k);
    }
    return k;
  };
  return {
    holdings: async (leader): Promise<Map<string, Holding>> => {
      const identity = identityOfLeader(leader);
      if (!identity) return o.others.holdings(leader);
      const since = Math.floor(now() / 1000) - SIGNAL_LOOKBACK_SEC;
      const rows = await o.sql<SealedRow[]>`
        SELECT commitment, epoch, iv, ciphertext FROM signals WHERE leader = ${identity} AND hidden_at IS NULL AND issued_at > ${since} ORDER BY issued_at`;
      const signals: Signal[] = [];
      for (const r of rows) {
        try {
          signals.push(await openSignal(await keyFor(identity, r.epoch), { iv: r.iv, ciphertext: r.ciphertext }, r.commitment));
        } catch {
          if (!broken.has(r.commitment)) o.log?.warn({ leader, commitment: r.commitment }, "a signal did not open with its week's key: left out");
          broken.add(r.commitment);
        }
      }
      return signalHoldings(signals);
    },
  };
}

/** Without SIGNALS_SECRET: a signals leader has no readable holdings, so its follows wait (and its copies stay as they are). */
export function withoutSignals(others: LeaderSource): LeaderSource {
  return {
    holdings: async (leader) => {
      if (identityOfLeader(leader)) throw new Error("this executor has no SIGNALS_SECRET, so it cannot read signal channels");
      return others.holdings(leader);
    },
  };
}
