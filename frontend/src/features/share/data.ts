import type { Call, CallerRecord, Trend } from "@/lib/api";
import type { Signature } from "@solana/kit";
import { BACKEND_URL } from "@/lib/config";
import { eventsNamed, eventsOf } from "@/lib/solana/events";
import { rpc } from "@/lib/solana/rpc";
import { attentionStory, baseIdentifier, trendName } from "@/lib/trends";
import type { PnlShare } from "./share";

/**
 * Server-side reads for the share pages and link cards. Each is cached briefly (cards are fetched
 * by crawlers in bursts) and fails soft: a card without data still renders.
 */

const REVALIDATE = 120;

async function getJson<T>(path: string, fresh = false): Promise<T | null> {
  try {
    const res = await fetch(`${BACKEND_URL}${path}`, { ...(fresh ? { cache: "no-store" as const } : { next: { revalidate: REVALIDATE } }), signal: AbortSignal.timeout(4000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

/**
 * A trend as the home cards show it (with its 24h change and hourly sparkline), any status. `fresh`
 * skips the data cache, whose first answer after a quiet spell is the old one (stale while revalidating).
 */
export async function trendCard(identifier: string, fresh = false): Promise<Trend | null> {
  const id = identifier.toLowerCase();
  const list = await getJson<{ trends: Trend[] }>("/v1/trends?all=1", fresh);
  return list?.trends.find((t) => t.identifier === id) ?? null;
}

export { attentionStory, baseIdentifier, trendName };

export interface SharedCall {
  call: Call;
  trend: Trend | null;
  /** The caller's record across resolved calls. */
  record: { hits: number; misses: number; hitRate: number } | null;
}

/**
 * One call by its id however old it is, with the trend and the caller's record; null when there is
 * no such call (or moderation hid it) or the link names another trend than the call's.
 */
export async function sharedCall(identifier: string, callId: number): Promise<SharedCall | null> {
  const id = identifier.toLowerCase();
  const [found, trend] = await Promise.all([getJson<{ call: Call; record: CallerRecord }>(`/v1/calls/${callId}`), trendCard(id)]);
  if (!found || found.call.identifier !== id) return null;
  return { call: found.call, trend, record: found.record };
}

export const callerName = (c: Pick<Call, "handle" | "caller">) => (c.handle ? `@${c.handle}` : `${c.caller.slice(0, 6)}...${c.caller.slice(-4)}`);

/** "24-hour", "7-day": a call's horizon as an adjective. */
export const horizonLabel = (sec: number) => (sec === 86_400 ? "24-hour" : sec >= 86_400 ? `${Math.round(sec / 86_400)}-day` : sec >= 3600 ? `${Math.round(sec / 3600)}-hour` : `${Math.round(sec / 60)}-minute`);
/** "24 hours", "7 days". */
export const horizonWords = (sec: number) => (sec === 86_400 ? "24 hours" : sec >= 86_400 ? `${Math.round(sec / 86_400)} days` : sec >= 3600 ? `${Math.round(sec / 3600)} hours` : `${Math.round(sec / 60)} minutes`);

// ---------------------------------------------------------------------------------------------
// Verifying a PnL share against Solana
// ---------------------------------------------------------------------------------------------

/** An attention perp close as the program emitted it (`PositionClosed`). */
export interface PerpClose {
  /** The trading account whose position closed. */
  owner: string;
  seq: number;
  trendNumber: number;
  /** Points. */
  exitIndex: number;
  /** USDC: the price PnL, the funding paid, the closing fee, and what the close paid out. */
  pnl: number;
  funding: number;
  fee: number;
  payout: number;
}

const cache = new Map<string, Promise<PerpClose[] | null>>();

/** The perp closes the Tredio program itself emitted in transaction `tx` (a successful one), or null. */
export function perpCloses(tx: string): Promise<PerpClose[] | null> {
  let p = cache.get(tx);
  if (!p) {
    p = (async () => {
      try {
        const t = await rpc.getTransaction(tx as Signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send();
        if (!t?.meta || t.meta.err) return null;
        return eventsNamed(eventsOf(t.meta.logMessages ?? []), "PositionClosed").map((e) => ({
          owner: e.account,
          seq: Number(e.seq),
          trendNumber: e.trendNumber,
          exitIndex: Number(e.exitIndex) / 1e6,
          pnl: Number(e.pnl) / 1e6,
          funding: Number(e.funding) / 1e6,
          fee: Number(e.fee) / 1e6,
          payout: Number(e.payout) / 1e6,
        }));
      } catch {
        // Unknown transaction or the node is unreachable: unverified, and worth asking again later.
        cache.delete(tx);
        return null;
      }
    })();
    cache.set(tx, p);
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
  }
  return p;
}

/**
 * The shared result as Solana records it, when the shared numbers check out; otherwise null. The
 * fields under the "Verified" badge come from the closing transaction's `PositionClosed` event,
 * never from the link: the trend, the exit and the PnL net of funding and the closing fee. The
 * account named in the event must be the one the link names.
 */
export async function verifiedPerpShare(share: PnlShare): Promise<{ share: PnlShare; owner: string } | null> {
  if (share.kind !== "attention" || !share.tx || !share.account) return null;
  const close = (await perpCloses(share.tx))?.find((c) => c.owner === share.account);
  if (!close) return null;
  if (share.exit !== null && Math.abs(close.exitIndex - share.exit) >= 0.006) return null;
  const net = close.pnl - close.funding - close.fee;
  if (Math.abs(net - share.pnl) >= 0.006) return null;
  const list = await getJson<{ trends: Trend[] }>("/v1/trends?all=1");
  const trend = list?.trends.find((t) => t.number === close.trendNumber) ?? null;
  return {
    owner: close.owner,
    share: {
      kind: "attention",
      market: trend ? trendName(trend) : `Trend #${close.trendNumber}`,
      side: share.side,
      pnl: net,
      roi: share.roi,
      entry: null,
      exit: close.exitIndex,
      leverage: null,
      tx: share.tx,
      account: close.owner,
      identifier: trend?.identifier ?? share.identifier,
    },
  };
}
