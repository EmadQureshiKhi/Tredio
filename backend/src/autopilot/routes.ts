import { equityCurve, followSettingsSchema, stats } from "@tredio/autopilot";
import { ownerRequests } from "@tredio/sdk";
import { Hono } from "hono";
import { z } from "zod";
import type { OwnerApprovals } from "../api/owner-approval";
import { rateLimit } from "../api/rate-limit";
import { type AccountReader, isSolanaAddress } from "../api/solana-auth";
import { type AccountKeys, type UserVars, userAuth } from "../api/user-auth";
import type { IndexerReader } from "../indexer";
import type { Log } from "../log";
import { ACTION_BITS, AUTOPILOT_ACTIONS, actionNames, identityOfLeader, isLeader, MAX_LEVERAGE, ruleSchema, type Rule } from "./rules";
import type { AutopilotService } from "./service";
import { type AutopilotStore, ruleHash, type StoredRule } from "./store";

/**
 * Autopilot and copy-trading API. Accounts build rules on Tredio's attention perps, backtest them
 * on the trend's own index history, grant the Autopilot executor's key a session on their trading
 * account (the program limits it to Autopilot's actions, an expiry and a daily USDC cap), and
 * enable rules that were backtested as they stand. Copy-trading follows another trading account's
 * attention perps, or a paid signals channel, within the follower's own caps. Admins run the
 * Tredio bot's rules and the kill switch. Following (or resuming a follow) and enabling a rule keep
 * trading after the session that asked is gone, so they also need the account owner's approval
 * (its wallet's signature or its passkey's assertion); pausing and stopping never do.
 */

export interface AutopilotRouteDeps {
  isRevoked: (tokenHash: string) => Promise<boolean>;
  store: AutopilotStore;
  service: AutopilotService;
  /** Reads a trading account (its sessions), to confirm a grant on chain. */
  account: AccountReader;
  /** The Autopilot executor's key (an address); Autopilot is off without it. */
  executorKey: string | undefined;
  /** Whether `follower` holds early access to a signals leader (`signals:<identity>`); copying those signals needs it. */
  signalAccess?: (follower: string, leader: string) => Promise<boolean>;
  /** Which keys may act for an account, and whether they still may. */
  keys: AccountKeys;
  /** The account owner's approval, which following and enabling rules need. */
  approvals: Pick<OwnerApprovals, "check">;
  sessionSecret: string;
  /** The Tredio bot's own trading account (its rules run on route "bot"). */
  botAccount: string | undefined;
  /** Leaders to copy, from the indexer; null when it is not configured. */
  indexer?: Pick<IndexerReader, "traders"> | null;
  /** The network that asked for each account's activation ticket (Store.signupNetworks), so trades among one person's accounts make no record. */
  signupNetworks?: (accounts: string[]) => Promise<Map<string, string>>;
  log: Log;
  now?: () => number;
}

export const BACKTEST_VALID_SEC = 24 * 3600;
export const MAX_ACTIVE_RULES = 10;
export const MAX_BACKTESTS_PER_HOUR = 30;
/** Grants last at most the program's longest session. */
export const MAX_GRANT_DAYS = 30;
/** A grant must have this long left for a rule to be enabled on it. */
export const GRANT_MIN_LEFT_SEC = 3600;

const backtestBody = z.object({ rule: z.unknown(), days: z.number().int().min(1).max(30).default(7) });
const ruleBody = z.object({ rule: z.unknown() });
const statusBody = z.object({
  status: z.enum(["enabled", "paused", "stopped"]),
  /** Enabling: the rule the app showed, and the owner's approval of exactly that rule. */
  ruleHash: z.string().optional(),
  approval: z.unknown().optional(),
});
const grantBody = z.object({
  /** USDC (6 decimals) the session may move out per UTC day. */
  dailyCap: z.string().regex(/^\d{1,15}$/).default("500000000"),
  validDays: z.number().int().min(1).max(MAX_GRANT_DAYS).default(7),
});
const followBody = z.object({
  leader: z.string().refine(isLeader, "a leader is a trading account address or a signals channel (signals:<identity>)"),
  settings: followSettingsSchema,
  approval: z.unknown().optional(),
});

const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");

export function parseRule(raw: unknown): { ok: true; rule: Rule } | { ok: false; error: string } {
  const rule = ruleSchema.safeParse(raw);
  return rule.success ? { ok: true, rule: rule.data } : { ok: false, error: issues(rule.error) };
}

function ruleJson(r: StoredRule) {
  return { id: r.id, owner: r.owner, rule: r.rule, ruleHash: r.ruleHash, status: r.status, statusReason: r.statusReason, route: r.route, backtestId: r.backtestId, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() };
}

const grantJson = (g: { sessionKey: string; status: string; statusReason?: string | null; validUntil: number; allowed: number; dailyCap: bigint; requestExpiresAt?: number | null }) => ({
  sessionKey: g.sessionKey,
  status: g.status,
  /** Why the grant ended (revoked on the account, expired, or asked for and never granted), or null. */
  statusReason: g.statusReason ?? null,
  /** While pending: when the request lapses unless the session is granted on chain (unix seconds). */
  requestExpiresAt: g.requestExpiresAt ?? null,
  validUntil: g.validUntil,
  allowed: g.allowed,
  actions: actionNames(g.allowed),
  dailyCap: g.dailyCap.toString(),
});

export function autopilotRoutes(d: AutopilotRouteDeps) {
  const now = d.now ?? Date.now;
  const nowSec = () => Math.floor(now() / 1000);
  type Vars = UserVars;
  const app = new Hono<Vars>();
  // Each signed-in route names its scope: reading needs `read`, backtesting `perps`, and anything
  // that changes the account's rules, grant or follows `account` (the owner or the app's own session).
  const auth = userAuth(d.sessionSecret, d.isRevoked, d.keys, now);
  // Per key that signed in: a narrow session (an agent's) backtesting cannot use up the owner's hour.
  const backtestLimit = rateLimit<Vars>(MAX_BACKTESTS_PER_HOUR, 3_600_000, (c) => `account:${c.get("user")}:${c.get("signer")}`, now);
  const off = { error: "Autopilot is not configured on this server" } as const;

  // Public: what Autopilot can trade (every live trend's attention perp) and anyone's track record.
  app.get("/autopilot/markets", async (c) => c.json({ markets: await d.service.markets() }));
  app.get("/autopilot/performance/:owner", async (c) => {
    const owner = c.req.param("owner");
    if (!isSolanaAddress(owner)) return c.json({ error: "bad account" }, 400);
    const trades = await d.store.closedTrades({ owner });
    return c.json({ owner, stats: stats(trades), equity: equityCurve(trades), followers: await d.store.followerCount(owner) });
  });
  // People to copy: the indexer's traders by realized PnL, those with a record first (the house is
  // left out; see IndexerReader.traders). `?demo=1` also lists the team's demo traders, each row
  // with its label (2), for a screen that tags them.
  const leadersCache = new Map<boolean, { at: number; body: unknown }>();
  app.get("/autopilot/leaders", async (c) => {
    if (!d.indexer) return c.json({ error: "trade history is not available" }, 503);
    const demo = c.req.query("demo") === "1";
    let cached = leadersCache.get(demo);
    if (!cached || now() - cached.at > 300_000) {
      const traders = await d.indexer.traders(50, d.signupNetworks, { demo });
      const followers = await Promise.all(traders.map((t) => d.store.followerCount(t.account)));
      cached = { at: now(), body: { leaders: traders.map((t, i) => ({ ...t, followers: followers[i] ?? 0 })) } };
      leadersCache.set(demo, cached);
    }
    return c.json(cached.body);
  });

  app.post("/autopilot/backtests", auth("perps"), backtestLimit, async (c) => {
    const body = backtestBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: issues(body.error) }, 400);
    const rule = parseRule(body.data.rule);
    if (!rule.ok) return c.json({ error: rule.error }, 400);
    const result = await d.service.backtest(rule.rule, body.data.days, nowSec()).catch((e: Error) => e);
    if (result instanceof Error) return c.json({ error: result.message }, 422);
    const id = await d.store.saveBacktest(c.get("user"), rule.rule, result);
    return c.json({ id, ruleHash: ruleHash(rule.rule), result });
  });

  app.get("/autopilot/rules", auth("read"), async (c) => c.json({ rules: (await d.store.rulesOf(c.get("user"))).map(ruleJson) }));

  app.post("/autopilot/rules", auth("account"), async (c) => {
    const body = ruleBody.safeParse(await c.req.json().catch(() => null));
    const rule = parseRule(body.success ? body.data.rule : undefined);
    if (!rule.ok) return c.json({ error: rule.error }, 400);
    if (!(await d.service.trendFor(rule.rule.trend))) return c.json({ error: `${rule.rule.trend} is not a listed trend` }, 400);
    if ((await d.store.rulesOf(c.get("user"))).length >= MAX_ACTIVE_RULES * 2) return c.json({ error: "too many rules; stop some first" }, 409);
    const created = await d.store.createRule(c.get("user"), rule.rule, "session");
    await d.store.addAudit(c.get("user"), "rule_created", { rule: rule.rule }, created.id);
    return c.json({ rule: ruleJson(created) }, 201);
  });

  const owned = async (id: number, user: string) => {
    const r = await d.store.rule(id);
    return r && r.owner === user ? r : null;
  };

  app.get("/autopilot/rules/:id", auth("read"), async (c) => {
    const r = await owned(Number(c.req.param("id")), c.get("user"));
    if (!r) return c.json({ error: "no such rule" }, 404);
    return c.json(await ruleDetail(d, r));
  });

  app.put("/autopilot/rules/:id", auth("account"), async (c) => {
    const body = ruleBody.safeParse(await c.req.json().catch(() => null));
    const rule = parseRule(body.success ? body.data.rule : undefined);
    if (!rule.ok) return c.json({ error: rule.error }, 400);
    const updated = await d.store.updateRule(Number(c.req.param("id")), c.get("user"), rule.rule);
    if (!updated) return c.json({ error: "pause the rule before editing it" }, 409);
    await d.store.addAudit(c.get("user"), "rule_edited", { rule: rule.rule }, updated.id);
    return c.json({ rule: ruleJson(updated) });
  });

  app.post("/autopilot/rules/:id/status", auth("account"), async (c) => {
    const body = statusBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: issues(body.error) }, 400);
    const r = await owned(Number(c.req.param("id")), c.get("user"));
    if (!r) return c.json({ error: "no such rule" }, 404);
    // Enabling is checked against the rule as stored: an edit since the app showed it voids the approval.
    const approve = async (): Promise<{ body: unknown; status: 403 | 409 | 503 } | null> => {
      if (body.data.ruleHash !== undefined && body.data.ruleHash.toLowerCase() !== r.ruleHash.toLowerCase()) {
        return { body: { error: "this rule changed since you opened it; reload it and try again" }, status: 409 };
      }
      return d.approvals.check(c.get("user"), ownerRequests.enableRule(r.id, r.ruleHash), body.data.approval);
    };
    return setRuleStatus(d, r, body.data.status, c.get("user"), nowSec(), (body2, status) => c.json(body2, status), approve);
  });

  // Grants: a session on the account for the executor's key, limited to Autopilot's actions.
  app.get("/autopilot/grant/terms", (c) =>
    d.executorKey
      ? c.json({ sessionKey: d.executorKey, allowed: AUTOPILOT_ACTIONS, actions: actionNames(AUTOPILOT_ACTIONS), maxDays: MAX_GRANT_DAYS })
      : c.json(off, 503),
  );
  app.get("/autopilot/grant", auth("read"), async (c) => {
    const g = await d.store.grant(c.get("user"), nowSec());
    return c.json({ grant: g ? grantJson(g) : null });
  });

  // The session the account's owner grants on chain (a GrantSession owner action), for the executor's key.
  app.post("/autopilot/grant", auth("account"), async (c) => {
    if (!d.executorKey) return c.json(off, 503);
    const body = grantBody.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: issues(body.error) }, 400);
    const user = c.get("user");
    const g = await d.store.requestGrant(user, d.executorKey, nowSec());
    await d.store.addAudit(user, "grant_requested", { sessionKey: d.executorKey, dailyCap: body.data.dailyCap, validDays: body.data.validDays });
    return c.json({ session: { session: d.executorKey, expires: nowSec() + body.data.validDays * 86_400, allowed: AUTOPILOT_ACTIONS, dailyCap: body.data.dailyCap }, requestExpiresAt: g.requestExpiresAt });
  });

  // Reads the account on chain and makes the grant active with the terms it holds.
  app.post("/autopilot/grant/confirm", auth("account"), async (c) => {
    if (!d.executorKey) return c.json(off, 503);
    const user = c.get("user");
    const g = await d.store.grant(user, nowSec());
    if (!g) return c.json({ error: "request a grant first" }, 404);
    let account: Awaited<ReturnType<AccountReader>>;
    try {
      account = await d.account(user);
    } catch {
      return c.json({ error: "could not check the account on chain; try again" }, 503);
    }
    const session = account?.sessions.find((s) => s.key === d.executorKey);
    if (!session || session.expires <= nowSec()) return c.json({ error: "the session is not active on the account yet" }, 409);
    if ((session.allowed & ~AUTOPILOT_ACTIONS) !== 0) return c.json({ error: `the session allows more than Autopilot asks for (${actionNames(session.allowed & ~AUTOPILOT_ACTIONS).join(", ")}); grant it again with Autopilot's terms` }, 409);
    if ((session.allowed & (1 << ACTION_BITS.perpOrder)) === 0) return c.json({ error: "the session does not allow perp orders, which Autopilot trades" }, 409);
    await d.store.activateGrant(user, d.executorKey, session.expires, session.allowed, session.dailyCap);
    await d.store.addAudit(user, "grant_active", { sessionKey: d.executorKey, validUntil: session.expires, allowed: session.allowed, dailyCap: session.dailyCap.toString() });
    return c.json({ grant: grantJson({ sessionKey: d.executorKey, status: "active", validUntil: session.expires, allowed: session.allowed, dailyCap: session.dailyCap }) });
  });

  // Copy-trading.
  app.get("/follows", auth("read"), async (c) => c.json({ follows: await d.store.follows({ follower: c.get("user") }) }));
  app.post("/follows", auth("account"), async (c) => {
    const raw = (await c.req.json().catch(() => null)) as { settings?: unknown } | null;
    const body = followBody.safeParse(raw);
    if (!body.success) return c.json({ error: issues(body.error) }, 400);
    if (body.data.settings.maxLeverage > MAX_LEVERAGE) return c.json({ error: `settings.maxLeverage: attention perps open at up to ${MAX_LEVERAGE}x` }, 400);
    const user = c.get("user");
    if (body.data.leader === user) return c.json({ error: "you cannot follow yourself" }, 400);
    const g = await d.store.grant(user, nowSec());
    if (g?.status !== "active" || g.validUntil <= nowSec()) return c.json({ error: "grant Autopilot access first: copies trade through its session on your account" }, 409);
    if (identityOfLeader(body.data.leader) && !(await d.signalAccess?.(user, body.data.leader))) return c.json({ error: "buy early access to these signals first: Autopilot copies them while it lasts" }, 402);
    // The approval covers the settings exactly as sent; what is stored follows from them.
    const refused = await d.approvals.check(user, ownerRequests.follow(body.data.leader, raw?.settings), body.data.approval);
    if (refused) return c.json(refused.body, refused.status);
    const f = await d.store.upsertFollow(user, body.data.leader, body.data.settings);
    await d.store.addAudit(user, "follow_started", { leader: f.leader, settings: f.settings }, null, f.id);
    return c.json({ follow: f }, 201);
  });
  app.post("/follows/:id/status", auth("account"), async (c) => {
    const body = z.object({ status: z.enum(["active", "paused", "stopped"]), approval: z.unknown().optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: issues(body.error) }, 400);
    // Resuming copies trades again, so it needs the owner (and, for signals, early access); pausing and stopping do not.
    if (body.data.status === "active") {
      const follow = (await d.store.follows({ follower: c.get("user") })).find((f) => f.id === Number(c.req.param("id")));
      if (follow && identityOfLeader(follow.leader) && !(await d.signalAccess?.(c.get("user"), follow.leader))) return c.json({ error: "your early access to these signals ended: renew it first" }, 402);
      const refused = await d.approvals.check(c.get("user"), ownerRequests.resumeFollow(Number(c.req.param("id"))), body.data.approval);
      if (refused) return c.json(refused.body, refused.status);
    }
    const ok = await d.store.setFollowStatus(Number(c.req.param("id")), c.get("user"), body.data.status);
    if (!ok) return c.json({ error: "no such follow" }, 404);
    await d.store.addAudit(c.get("user"), `follow_${body.data.status}`, {}, null, Number(c.req.param("id")));
    return c.json({ ok: true });
  });

  return app;
}

/** Rule detail: the rule, its positions, performance and recent audit log. */
export async function ruleDetail(d: Pick<AutopilotRouteDeps, "store">, r: StoredRule) {
  const [positions, trades, audit] = await Promise.all([d.store.positions({ ruleId: r.id }), d.store.closedTrades({ ruleId: r.id }), d.store.audit({ ruleId: r.id }, 50)]);
  const backtest = r.backtestId ? await d.store.backtest(r.backtestId) : null;
  return {
    rule: ruleJson(r),
    stats: stats(trades),
    equity: equityCurve(trades),
    positions,
    audit,
    backtest: backtest ? { id: backtest.id, createdAt: backtest.createdAt.toISOString(), stats: backtest.result.stats, warnings: backtest.result.warnings } : null,
  };
}

/**
 * Enables, pauses or stops a rule. Enabling needs a valid rule on a listed trend, a recent
 * backtest of exactly this rule and, for accounts, an active grant; `approve` runs once those hold
 * (the owner's approval for accounts).
 */
export async function setRuleStatus<R>(
  d: Pick<AutopilotRouteDeps, "store" | "service">,
  r: StoredRule,
  status: "enabled" | "paused" | "stopped",
  by: string,
  nowSec: number,
  reply: (body: unknown, status: 200 | 403 | 409 | 503) => R,
  approve?: () => Promise<{ body: unknown; status: 403 | 409 | 503 } | null>,
): Promise<R> {
  if (status === "enabled") {
    const valid = parseRule(r.rule);
    if (!valid.ok) return reply({ error: `${valid.error}; edit the rule first` }, 409);
    const kill = await d.store.killSwitch();
    if (kill.engaged) return reply({ error: `Autopilot is halted: ${kill.reason ?? "kill switch engaged"}` }, 409);
    const bt = await d.store.recentBacktest(r.owner, r.ruleHash, BACKTEST_VALID_SEC);
    if (!bt) return reply({ error: "backtest this exact rule first (backtests count for 24 hours)" }, 409);
    if (!(await d.service.trendFor(r.rule.trend))) return reply({ error: `${r.rule.trend} is not a listed trend yet` }, 409);
    if (r.route === "session") {
      const g = await d.store.grant(r.owner, nowSec);
      if (g?.status !== "active" || g.validUntil < nowSec + GRANT_MIN_LEFT_SEC) return reply({ error: "grant Autopilot access to your account first" }, 409);
    }
    const enabledCount = (await d.store.rulesOf(r.owner)).filter((x) => x.status === "enabled").length;
    if (r.status !== "enabled" && enabledCount >= MAX_ACTIVE_RULES) return reply({ error: `at most ${MAX_ACTIVE_RULES} rules run at once` }, 409);
    const refused = approve ? await approve() : null;
    if (refused) return reply(refused.body, refused.status);
    const updated = await d.store.setStatus(r.id, "enabled", null, bt.id);
    await d.store.addAudit(r.owner, "rule_enabled", { by, backtestId: bt.id, backtest: bt.result.stats }, r.id);
    return reply({ rule: ruleJson(updated!) }, 200);
  }
  const updated = await d.store.setStatus(r.id, status, status === "stopped" ? "stopped by owner" : "paused by owner");
  await d.store.addAudit(r.owner, `rule_${status}`, { by }, r.id);
  return reply({ rule: ruleJson(updated!) }, 200);
}

/** Admin routes for the Tredio bot's rules and the kill switch. */
export function autopilotAdminRoutes(d: AutopilotRouteDeps) {
  const app = new Hono<{ Variables: { admin: string } }>();
  const nowSec = () => Math.floor((d.now ?? Date.now)() / 1000);
  app.get("/autopilot", async (c) => {
    const [kill, enabled] = await Promise.all([d.store.killSwitch(), d.store.enabledRules()]);
    return c.json({ kill, enabled: enabled.map(ruleJson), recent: await d.store.audit({}, 50), bot: d.botAccount ?? null, executorKey: d.executorKey ?? null });
  });
  app.post("/autopilot/kill", async (c) => {
    const body = z.object({ engaged: z.boolean(), reason: z.string().max(200).optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: issues(body.error) }, 400);
    await d.store.setKillSwitch(body.data.engaged, body.data.reason ?? null, c.get("admin"));
    await d.store.addAudit(c.get("admin"), body.data.engaged ? "kill_engaged" : "kill_released", { reason: body.data.reason ?? null });
    d.log.warn({ by: c.get("admin"), engaged: body.data.engaged }, "autopilot kill switch");
    return c.json({ kill: await d.store.killSwitch() });
  });
  app.post("/autopilot/bot/rules", async (c) => {
    if (!d.botAccount) return c.json({ error: "AUTOPILOT_BOT_TRADING_ACCOUNT is not set" }, 503);
    const body = ruleBody.safeParse(await c.req.json().catch(() => null));
    const rule = parseRule(body.success ? body.data.rule : undefined);
    if (!rule.ok) return c.json({ error: rule.error }, 400);
    const created = await d.store.createRule(d.botAccount, rule.rule, "bot");
    await d.store.addAudit(d.botAccount, "rule_created", { by: c.get("admin"), rule: rule.rule }, created.id);
    return c.json({ rule: ruleJson(created) }, 201);
  });
  app.post("/autopilot/bot/backtests", async (c) => {
    if (!d.botAccount) return c.json({ error: "AUTOPILOT_BOT_TRADING_ACCOUNT is not set" }, 503);
    const body = backtestBody.safeParse(await c.req.json().catch(() => null));
    const rule = parseRule(body.success ? body.data.rule : undefined);
    if (!body.success || !rule.ok) return c.json({ error: rule.ok ? "bad request" : rule.error }, 400);
    const result = await d.service.backtest(rule.rule, body.data.days, nowSec()).catch((e: Error) => e);
    if (result instanceof Error) return c.json({ error: result.message }, 422);
    return c.json({ id: await d.store.saveBacktest(d.botAccount, rule.rule, result), result });
  });
  app.post("/autopilot/bot/rules/:id/status", async (c) => {
    const body = statusBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: issues(body.error) }, 400);
    const r = await d.store.rule(Number(c.req.param("id")));
    if (!r || r.route !== "bot") return c.json({ error: "no such bot rule" }, 404);
    return setRuleStatus(d, r, body.data.status, c.get("admin"), nowSec(), (b, s) => c.json(b, s));
  });
  app.get("/autopilot/bot/rules/:id", async (c) => {
    const r = await d.store.rule(Number(c.req.param("id")));
    if (!r || r.route !== "bot") return c.json({ error: "no such bot rule" }, 404);
    return c.json(await ruleDetail(d, r));
  });
  return app;
}
