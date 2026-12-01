import { createHash } from "node:crypto";
import { type BacktestResult, type ClosedTrade, type FollowSettings, withFollowDefaults } from "@tredio/autopilot";
import type { Sql } from "../db";
import type { Rule } from "./rules";

/** Autopilot, grants and copy-trading tables. Accounts are base58 addresses, stored as they are. */

export type RuleStatus = "draft" | "enabled" | "paused" | "stopped";
/** How a rule trades: through the session an account granted the executor, or from the Tredio bot's own account. */
export type Route = "session" | "bot";

export interface StoredRule {
  id: number;
  owner: string;
  rule: Rule;
  ruleHash: string;
  status: RuleStatus;
  route: Route;
  backtestId: number | null;
  statusReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Grant {
  owner: string;
  /** The executor's key the session is for. */
  sessionKey: string;
  status: "pending" | "active" | "revoked" | "expired";
  /** Why the grant ended, or null. */
  statusReason: string | null;
  /** The session's expiry (unix seconds), as read on chain when confirmed. */
  validUntil: number;
  /** The program's action bits the session allows. */
  allowed: number;
  /** USDC (6 decimals) the session may move out per UTC day. */
  dailyCap: bigint;
  /** While pending: when the request lapses (unix seconds). */
  requestExpiresAt: number | null;
}

/** How long the owner has to grant the session on chain after asking. */
export const GRANT_REQUEST_TTL_SEC = 3600;
export const GRANT_REQUEST_LAPSED = "Autopilot access was asked for but never granted on your account. Ask again to give it access.";

export interface Follow {
  id: number;
  follower: string;
  leader: string;
  settings: FollowSettings;
  status: "active" | "paused" | "stopped";
  statusReason: string | null;
  createdAt: Date;
}

/** Stable hash of a rule, so a backtest is tied to exactly the rule that is enabled. */
export function ruleHash(rule: Rule): string {
  const canonical = (v: unknown): unknown =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, x]) => [k, canonical(x)]),
        )
      : v;
  return createHash("sha256").update(JSON.stringify(canonical(rule))).digest("hex").slice(0, 32);
}

interface RuleRow {
  id: string;
  owner: string;
  rule: Rule;
  rule_hash: string;
  status: RuleStatus;
  route: Route;
  backtest_id: string | null;
  status_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

const toRule = (r: RuleRow): StoredRule => ({
  id: Number(r.id),
  owner: r.owner,
  rule: r.rule,
  ruleHash: r.rule_hash,
  status: r.status,
  route: r.route,
  backtestId: r.backtest_id === null ? null : Number(r.backtest_id),
  statusReason: r.status_reason,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class AutopilotStore {
  constructor(readonly sql: Sql) {}

  async createRule(owner: string, rule: Rule, route: Route): Promise<StoredRule> {
    const rows = await this.sql<RuleRow[]>`
      INSERT INTO autopilot_rules (owner, rule, rule_hash, route) VALUES (${owner}, ${this.sql.json(rule as never)}, ${ruleHash(rule)}, ${route})
      RETURNING *`;
    return toRule(rows[0]!);
  }

  async rule(id: number): Promise<StoredRule | null> {
    const rows = await this.sql<RuleRow[]>`SELECT * FROM autopilot_rules WHERE id = ${id}`;
    return rows[0] ? toRule(rows[0]) : null;
  }

  async rulesOf(owner: string): Promise<StoredRule[]> {
    const rows = await this.sql<RuleRow[]>`SELECT * FROM autopilot_rules WHERE owner = ${owner} AND status <> 'stopped' ORDER BY updated_at DESC`;
    return rows.map(toRule);
  }

  async enabledRules(): Promise<StoredRule[]> {
    const rows = await this.sql<RuleRow[]>`SELECT * FROM autopilot_rules WHERE status = 'enabled' ORDER BY id`;
    return rows.map(toRule);
  }

  /** Replaces a rule that is not running; its backtest no longer applies. */
  async updateRule(id: number, owner: string, rule: Rule): Promise<StoredRule | null> {
    const rows = await this.sql<RuleRow[]>`
      UPDATE autopilot_rules SET rule = ${this.sql.json(rule as never)}, rule_hash = ${ruleHash(rule)}, backtest_id = NULL, updated_at = now()
       WHERE id = ${id} AND owner = ${owner} AND status IN ('draft', 'paused')
      RETURNING *`;
    return rows[0] ? toRule(rows[0]) : null;
  }

  async setStatus(id: number, status: RuleStatus, reason: string | null, backtestId?: number): Promise<StoredRule | null> {
    const rows = await this.sql<RuleRow[]>`
      UPDATE autopilot_rules SET status = ${status}, status_reason = ${reason}, backtest_id = COALESCE(${backtestId ?? null}, backtest_id), updated_at = now()
       WHERE id = ${id} RETURNING *`;
    return rows[0] ? toRule(rows[0]) : null;
  }

  async saveBacktest(owner: string, rule: Rule, result: BacktestResult): Promise<number> {
    const rows = await this.sql<{ id: string }[]>`
      INSERT INTO autopilot_backtests (owner, rule, rule_hash, result) VALUES (${owner}, ${this.sql.json(rule as never)}, ${ruleHash(rule)}, ${this.sql.json(result as never)})
      RETURNING id`;
    return Number(rows[0]!.id);
  }

  /** The newest backtest of exactly this rule within `maxAgeSec`, or null. */
  async recentBacktest(owner: string, hash: string, maxAgeSec: number): Promise<{ id: number; result: BacktestResult; createdAt: Date } | null> {
    const rows = await this.sql<{ id: string; result: BacktestResult; created_at: Date }[]>`
      SELECT id, result, created_at FROM autopilot_backtests
       WHERE owner = ${owner} AND rule_hash = ${hash} AND created_at > now() - make_interval(secs => ${maxAgeSec})
       ORDER BY created_at DESC LIMIT 1`;
    const r = rows[0];
    return r ? { id: Number(r.id), result: r.result, createdAt: r.created_at } : null;
  }

  async backtest(id: number): Promise<{ id: number; owner: string; rule: Rule; result: BacktestResult; createdAt: Date } | null> {
    const rows = await this.sql<{ id: string; owner: string; rule: Rule; result: BacktestResult; created_at: Date }[]>`SELECT * FROM autopilot_backtests WHERE id = ${id}`;
    const r = rows[0];
    return r ? { id: Number(r.id), owner: r.owner, rule: r.rule, result: r.result, createdAt: r.created_at } : null;
  }

  /** The account's grant; a request still pending past its expiry is marked expired first. */
  async grant(owner: string, nowSec: number = Math.floor(Date.now() / 1000)): Promise<Grant | null> {
    await this.sql`
      UPDATE autopilot_grants SET status = 'expired', status_reason = ${GRANT_REQUEST_LAPSED}, request_expires_at = NULL, updated_at = now()
       WHERE owner = ${owner} AND status = 'pending' AND request_expires_at IS NOT NULL AND request_expires_at <= ${nowSec}`;
    const rows = await this.sql<{ owner: string; session_key: string; status: Grant["status"]; status_reason: string | null; valid_until: string; allowed: number; daily_cap: string; request_expires_at: string | null }[]>`
      SELECT owner, session_key, status, status_reason, valid_until, allowed, daily_cap, request_expires_at FROM autopilot_grants WHERE owner = ${owner}`;
    const r = rows[0];
    return r
      ? {
          owner: r.owner,
          sessionKey: r.session_key,
          status: r.status,
          statusReason: r.status_reason,
          validUntil: Number(r.valid_until),
          allowed: r.allowed,
          dailyCap: BigInt(r.daily_cap),
          requestExpiresAt: r.status === "pending" && r.request_expires_at !== null ? Number(r.request_expires_at) : null,
        }
      : null;
  }

  /**
   * Records that `owner` was asked to grant the executor's key. An active, unexpired grant stays
   * active (asking again only renews it once the account grants the new terms on chain).
   */
  async requestGrant(owner: string, sessionKey: string, nowSec: number): Promise<Grant> {
    await this.sql`
      INSERT INTO autopilot_grants AS g (owner, session_key, status, request_expires_at) VALUES (${owner}, ${sessionKey}, 'pending', ${nowSec + GRANT_REQUEST_TTL_SEC})
      ON CONFLICT (owner) DO UPDATE SET
        status = CASE WHEN g.status = 'active' AND g.valid_until > ${nowSec} AND g.session_key = EXCLUDED.session_key THEN g.status ELSE 'pending' END,
        status_reason = NULL,
        session_key = EXCLUDED.session_key,
        request_expires_at = EXCLUDED.request_expires_at,
        updated_at = now()`;
    return (await this.grant(owner, nowSec))!;
  }

  /** True for a key `account` granted (or was asked to grant) Autopilot: it belongs to the executor, not the account. */
  async isGrantKey(account: string, key: string): Promise<boolean> {
    const rows = await this.sql`SELECT 1 FROM autopilot_grants WHERE owner = ${account} AND session_key = ${key} LIMIT 1`;
    return rows.length > 0;
  }

  /** Makes the grant active with the terms the account granted on chain. */
  async activateGrant(owner: string, sessionKey: string, validUntil: number, allowed: number, dailyCap: bigint): Promise<boolean> {
    const rows = await this.sql`
      UPDATE autopilot_grants SET session_key = ${sessionKey}, status = 'active', status_reason = NULL, request_expires_at = NULL, valid_until = ${validUntil}, allowed = ${allowed}, daily_cap = ${dailyCap.toString()}, updated_at = now()
       WHERE owner = ${owner} RETURNING owner`;
    return rows.length > 0;
  }

  /** Sets a grant's status; `reason` says why it ended (null for a grant that did not). */
  async setGrantStatus(owner: string, status: Grant["status"], reason: string | null = null): Promise<void> {
    await this.sql`UPDATE autopilot_grants SET status = ${status}, status_reason = ${reason}, updated_at = now() WHERE owner = ${owner}`;
  }

  /** Closed positions of a rule (or of every rule and copy of an owner), as trades. */
  async closedTrades(where: { ruleId?: number; owner?: string; followId?: number }): Promise<ClosedTrade[]> {
    const rows = await this.sql<
      { side: "long" | "short"; opened_at: Date; closed_at: Date; entry_price: number; exit_price: number; size: number; margin_usdc: number; pnl_usdc: number; fees_usdc: number; close_reason: string }[]
    >`
      SELECT side, opened_at, closed_at, entry_price, exit_price, size, margin_usdc, pnl_usdc, fees_usdc, close_reason
        FROM autopilot_positions
       WHERE status = 'closed' AND pnl_usdc IS NOT NULL
         AND (${where.ruleId ?? null}::bigint IS NULL OR rule_id = ${where.ruleId ?? null})
         AND (${where.followId ?? null}::bigint IS NULL OR follow_id = ${where.followId ?? null})
         AND (${where.owner ?? null}::text IS NULL OR owner = ${where.owner ?? null})
       ORDER BY closed_at`;
    return rows.map((r) => ({
      side: r.side,
      openedAt: Math.floor(r.opened_at.getTime() / 1000),
      closedAt: Math.floor(r.closed_at.getTime() / 1000),
      entryPrice: r.entry_price,
      exitPrice: r.exit_price,
      size: r.size,
      marginUsdc: r.margin_usdc,
      pnlUsdc: r.pnl_usdc,
      feesUsdc: r.fees_usdc,
      reason: r.close_reason,
    }));
  }

  async positions(where: { ruleId?: number; owner?: string }, limit = 50) {
    return this.sql<
      {
        id: string;
        rule_id: string | null;
        follow_id: string | null;
        market: string;
        side: string;
        status: string;
        size: number;
        entry_price: number | null;
        margin_usdc: number;
        leverage: number;
        opened_at: Date | null;
        closed_at: Date | null;
        exit_price: number | null;
        pnl_usdc: number | null;
        fees_usdc: number;
        close_reason: string | null;
        signal: Record<string, unknown>;
      }[]
    >`
      SELECT id, rule_id, follow_id, market, side, status, size, entry_price, margin_usdc, leverage, opened_at, closed_at, exit_price, pnl_usdc, fees_usdc, close_reason, signal
        FROM autopilot_positions
       WHERE (${where.ruleId ?? null}::bigint IS NULL OR rule_id = ${where.ruleId ?? null})
         AND (${where.owner ?? null}::text IS NULL OR owner = ${where.owner ?? null})
       ORDER BY created_at DESC LIMIT ${limit}`;
  }

  async audit(where: { ruleId?: number; owner?: string }, limit = 100) {
    return this.sql<{ id: string; at: Date; event: string; rule_id: string | null; follow_id: string | null; detail: Record<string, unknown> }[]>`
      SELECT id, at, event, rule_id, follow_id, detail FROM autopilot_audit
       WHERE (${where.ruleId ?? null}::bigint IS NULL OR rule_id = ${where.ruleId ?? null})
         AND (${where.owner ?? null}::text IS NULL OR owner = ${where.owner ?? null})
       ORDER BY id DESC LIMIT ${limit}`;
  }

  async addAudit(owner: string, event: string, detail: Record<string, unknown>, ruleId: number | null = null, followId: number | null = null): Promise<void> {
    await this.sql`INSERT INTO autopilot_audit (owner, rule_id, follow_id, event, detail) VALUES (${owner}, ${ruleId}, ${followId}, ${event}, ${this.sql.json(detail as never)})`;
  }

  async killSwitch(): Promise<{ engaged: boolean; reason: string | null; updatedBy: string | null; updatedAt: Date | null }> {
    const rows = await this.sql<{ value: { engaged: boolean; reason?: string }; updated_by: string | null; updated_at: Date }[]>`
      SELECT value, updated_by, updated_at FROM autopilot_control WHERE key = 'kill'`;
    const r = rows[0];
    return { engaged: r?.value.engaged ?? false, reason: r?.value.reason ?? null, updatedBy: r?.updated_by ?? null, updatedAt: r?.updated_at ?? null };
  }

  async setKillSwitch(engaged: boolean, reason: string | null, by: string): Promise<void> {
    await this.sql`
      INSERT INTO autopilot_control (key, value, updated_by) VALUES ('kill', ${this.sql.json({ engaged, reason } as never)}, ${by})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
  }

  async follows(where: { follower?: string; leader?: string }): Promise<Follow[]> {
    const rows = await this.sql<{ id: string; follower: string; leader: string; settings: FollowSettings; status: Follow["status"]; status_reason: string | null; created_at: Date }[]>`
      SELECT * FROM follows
       WHERE (${where.follower ?? null}::text IS NULL OR follower = ${where.follower ?? null})
         AND (${where.leader ?? null}::text IS NULL OR leader = ${where.leader ?? null})
         AND status <> 'stopped'
       ORDER BY created_at DESC`;
    return rows.map((r) => ({ id: Number(r.id), follower: r.follower, leader: r.leader, settings: withFollowDefaults(r.settings), status: r.status, statusReason: r.status_reason, createdAt: r.created_at }));
  }

  /** Starts a follow or sets new caps; either way it copies again, and a loss-cap close-out ends. */
  async upsertFollow(follower: string, leader: string, settings: FollowSettings): Promise<Follow> {
    const rows = await this.sql<{ id: string; follower: string; leader: string; settings: FollowSettings; status: Follow["status"]; status_reason: string | null; created_at: Date }[]>`
      INSERT INTO follows (follower, leader, settings) VALUES (${follower}, ${leader}, ${this.sql.json(settings as never)})
      ON CONFLICT (follower, leader) DO UPDATE SET settings = EXCLUDED.settings, status = 'active', status_reason = NULL, closing_out = false, updated_at = now()
      RETURNING *`;
    const r = rows[0]!;
    return { id: Number(r.id), follower: r.follower, leader: r.leader, settings: r.settings, status: r.status, statusReason: r.status_reason, createdAt: r.created_at };
  }

  /** Resuming ends a loss-cap close-out (the executor checks the cap again); pausing and stopping leave it running. */
  async setFollowStatus(id: number, follower: string, status: Follow["status"]): Promise<boolean> {
    const rows = await this.sql`
      UPDATE follows SET status = ${status}, status_reason = NULL, closing_out = closing_out AND ${status !== "active"}, updated_at = now()
       WHERE id = ${id} AND follower = ${follower} RETURNING id`;
    return rows.length > 0;
  }

  async followerCount(leader: string): Promise<number> {
    const rows = await this.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM follows WHERE leader = ${leader} AND status = 'active'`;
    return rows[0]?.n ?? 0;
  }
}
