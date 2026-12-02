import { Hono } from "hono";
import type { ExecutorDb } from "./db";
import type { ExecutorStatus } from "./executor";
import type { SendStats } from "./send";

/** Warn this long before the bot's session ends, so it is granted again before the bot stops. */
export const BOT_SESSION_WARN_SEC = 3 * 86_400;
/** The fee payer should hold at least this (SOL) for fees and the rent of the positions it opens. */
export const FEE_PAYER_MIN_SOL = 0.05;

export interface HealthDeps {
  status: () => ExecutorStatus;
  stats: ExecutorDb["stats"];
  cluster: string;
  tickSec: number;
  /** The executor's session key (the address accounts grant), or null when it trades nothing but the bot. */
  sessionKey: string | null;
  /** The bot's trading account and its session's expiry on chain (null when the account holds no session for the bot's key). */
  bot?: () => Promise<{ account: string; sessionKey: string; expiresAt: number | null } | null>;
  /** The fee payer's address and SOL balance, when one is set. */
  feePayer?: () => Promise<{ address: string; balanceSol: number } | null>;
  sponsorUrl: string | null;
  sends: () => SendStats;
  /** When the process started (unix seconds). */
  startedAt?: number;
  now?: () => number;
}

/**
 * GET /health in the shape every Tredio service reports: `ok`, the wallets it pays from, alerts,
 * the last error, when it last did its work, facts for the status page and flags that degrade it
 * (the kill switch, a sponsor that keeps declining).
 */
export async function healthReport(d: HealthDeps): Promise<{ httpStatus: 200 | 503; body: Record<string, unknown> }> {
  const nowSec = Math.floor((d.now ?? Date.now)() / 1000);
  const s = d.status();
  const settle = <T>(p: Promise<T> | undefined) => (p ?? Promise.resolve(null as T)).then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
  const [stats, bot, feePayer] = await Promise.all([settle(d.stats(nowSec)), settle(d.bot?.()), settle(d.feePayer?.())]);
  const sends = d.sends();
  const alerts: Record<string, string> = {};
  const ticking = s.lastTickAt !== null && nowSec - s.lastTickAt <= d.tickSec * 4;
  if (!ticking) alerts.stale = s.lastTickAt === null ? "no tick yet" : `no tick for ${nowSec - s.lastTickAt}s`;
  if (s.failingTicks >= 3) alerts.ticks = `${s.failingTicks} ticks in a row failed: ${s.lastError ?? "unknown"}`;
  if (!stats.ok) alerts.database = `database unreachable: ${stats.error}`;
  if (stats.ok && stats.v.inFlight > 10) alerts.orders = `${stats.v.inFlight} orders are in flight`;
  if (stats.ok && stats.v.grants > 0 && d.sessionKey === null) alerts.grants = `${stats.v.grants} active grants, but AUTOPILOT_SESSION_KEYPAIR is not set`;
  if (feePayer.ok && feePayer.v && feePayer.v.balanceSol < FEE_PAYER_MIN_SOL) alerts.feePayer = `the fee payer holds ${feePayer.v.balanceSol.toFixed(4)} SOL, below ${FEE_PAYER_MIN_SOL}`;
  if (!d.sponsorUrl && !(feePayer.ok && feePayer.v)) alerts.fees = "neither a sponsor nor a fee payer is set";
  const botView = bot.ok ? bot.v : null;
  const botExpired = botView !== null && (botView.expiresAt === null || botView.expiresAt <= nowSec);
  if (botView && botExpired) alerts.botSession = botView.expiresAt === null ? "the bot's account holds no session for its key; grant it again" : "the bot's session has ended; grant it again";
  else if (botView?.expiresAt && botView.expiresAt - nowSec < BOT_SESSION_WARN_SEC) alerts.botSession = `the bot's session ends in ${Math.ceil((botView.expiresAt - nowSec) / 3600)}h; grant it again`;
  const ok = ticking && stats.ok && s.failingTicks < 3 && !alerts.feePayer && !alerts.fees && !botExpired;
  const flags = [...(s.kill.engaged ? ["kill switch engaged"] : []), ...(d.sessionKey === null ? ["no session key: only the bot trades"] : [])];
  const facts = [
    ...(s.lastTickAt !== null ? [{ label: "Last tick", at: s.lastTickAt }, { label: "Tick took", value: `${s.lastTickMs} ms` }] : []),
    { label: "Kill switch", value: s.kill.engaged ? `engaged${s.kill.reason ? `: ${s.kill.reason}` : ""}` : "off", tone: s.kill.engaged ? "bad" : "ok" },
    ...(stats.ok
      ? [
          { label: "Rules running", value: String(stats.v.rules) },
          { label: "Grants", value: `${stats.v.grants} active` },
          { label: "Follows", value: `${stats.v.follows} active, ${stats.v.leaders} leaders` },
          { label: "Orders in flight", value: String(stats.v.inFlight), tone: stats.v.inFlight > 10 ? "warn" : undefined },
          { label: "Orders today", value: `${stats.v.today.filled} filled, ${stats.v.today.unfilled} unfilled, ${stats.v.today.failed} failed`, tone: stats.v.today.failed > 0 ? "warn" : undefined },
        ]
      : []),
    { label: "Session key", value: d.sessionKey ?? "not set", tone: d.sessionKey ? undefined : "warn" },
    { label: "Sends", value: `${sends.sponsored} sponsored, ${sends.selfPaid} paid by the fee payer, ${sends.sponsorRefusals} declined by the sponsor`, tone: sends.sponsorRefusals > 0 ? "warn" : undefined },
    { label: "Bot", value: botView ? botView.account : "not configured", tone: botView ? undefined : "neutral" },
  ];
  return {
    httpStatus: ok ? 200 : 503,
    body: {
      ok,
      service: "autopilot",
      cluster: d.cluster,
      startedAt: d.startedAt ?? null,
      wallets: feePayer.ok && feePayer.v ? [{ label: "Fee payer", address: feePayer.v.address, balanceSol: feePayer.v.balanceSol }] : [],
      sessionKey: d.sessionKey,
      sponsor: d.sponsorUrl ? { lastRefusal: sends.lastSponsorRefusal } : null,
      alerts,
      lastError: s.lastError,
      lastWorkAt: s.lastTickAt,
      kill: s.kill,
      facts,
      flags,
    },
  };
}

export function healthApp(d: HealthDeps): Hono {
  const app = new Hono();
  // Liveness for the container: the process serves, whatever the database or the chain says.
  app.get("/live", (c) => c.json({ live: true }));
  app.get("/health", async (c) => {
    const r = await healthReport(d);
    return c.json(r.body, r.httpStatus);
  });
  return app;
}
