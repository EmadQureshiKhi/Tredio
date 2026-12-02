import { type FollowSettings, type Holding, type Rule, type Side, withFollowDefaults } from "@tredio/autopilot";
import postgres from "postgres";

/**
 * The executor's reads and writes. The schema belongs to the backend (backend/src/db/schema); this
 * only reads and writes its rows. Accounts, leaders and keys are base58 and kept exactly as they
 * are. The times its decisions read back (when an order was created, a position opened or closed)
 * come from the executor's own clock (`at`, unix seconds), so a day, a cooldown or an order's age is
 * measured on one clock.
 */

export type Sql = postgres.Sql;

/**
 * TLS for `url`: what its `sslmode` asks for, else none for this machine or a host on the Compose
 * network (a name without a dot, like `postgres`), and required for any other, hosted, database.
 */
export function sslFor(url: string): false | "allow" | "prefer" | "require" | "verify-full" {
  const u = new URL(url);
  const mode = u.searchParams.get("sslmode");
  if (mode === "disable") return false;
  if (mode === "allow" || mode === "prefer" || mode === "require" || mode === "verify-full") return mode;
  if (mode === "verify-ca") return "require";
  const host = u.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || !host.includes(".") ? false : "require";
}

/** A client for `url`, with TLS as `sslFor` decides; `schema` scopes it (trials and tests). */
export function connect(url: string, opts: { max?: number; schema?: string } = {}): Sql {
  return postgres(url, {
    max: opts.max ?? 5,
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: sslFor(url),
    // Poolers in transaction mode do not keep prepared statements across connections.
    prepare: false,
    onnotice: () => {},
    connection: { application_name: "tredio-autopilot", ...(opts.schema ? { search_path: opts.schema } : {}) },
  });
}

export type RuleStatus = "draft" | "enabled" | "paused" | "stopped";
/** session: an account's rule, traded through the session it granted the executor; bot: the Tredio bot's own account. */
export type Route = "session" | "bot";

export interface RuleRow {
  id: number;
  owner: string;
  rule: Rule;
  status: RuleStatus;
  route: Route;
}

export type PositionStatus = "opening" | "open" | "closing" | "closed" | "failed";

export interface PositionRow {
  id: number;
  owner: string;
  ruleId: number | null;
  followId: number | null;
  /** The trend's identifier: the attention perp it trades. */
  market: string;
  side: Side;
  status: PositionStatus;
  /** Contracts (USDC per index point). */
  size: number;
  /** Index points. */
  entryPrice: number | null;
  /** USDC: requested (fee included) until filled, then the net margin. */
  marginUsdc: number;
  leverage: number;
  /** The position's number on the account (its PDA seed). */
  perpSeq: bigint | null;
  openedAt: number | null;
  feesUsdc: number;
  signal: Record<string, unknown>;
}

export interface OrderRow {
  id: number;
  intent: string;
  owner: string;
  positionId: number | null;
  market: string;
  action: "open" | "close" | "reduce";
  side: Side;
  size: number;
  /** The acceptable index in points; 0 when a close is unbounded. */
  worstPrice: number;
  leverage: number;
  status: "pending" | "sent" | "filled" | "unfilled" | "failed";
  attempts: number;
  signature: string | null;
  reason: string | null;
  /** Unix seconds. */
  createdAt: number;
}

export interface GrantRow {
  owner: string;
  sessionKey: string;
  validUntil: number;
  allowed: number;
  dailyCap: bigint;
}

export interface FollowRow {
  id: number;
  follower: string;
  leader: string;
  settings: FollowSettings;
  status: "active" | "paused" | "stopped";
  /** Its loss cap was reached: every open copy is being closed, whatever the status. */
  closingOut: boolean;
  createdAt: number;
}

type Row = Record<string, unknown>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const secs = (v: unknown) => (v instanceof Date ? Math.floor(v.getTime() / 1000) : null);
const ts = (sec: number) => new Date(sec * 1000);
/** A retired trend's return is listed as `<base>.2` up to `<base>.9`. */
export const listingsOf = (identifier: string) => {
  const base = identifier.replace(/\.[2-9]$/, "");
  return [base, ...Array.from({ length: 8 }, (_, i) => `${base}.${i + 2}`)];
};

const toPosition = (r: Row): PositionRow => ({
  id: Number(r.id),
  owner: r.owner as string,
  ruleId: num(r.rule_id),
  followId: num(r.follow_id),
  market: r.market as string,
  side: r.side as Side,
  status: r.status as PositionStatus,
  size: Number(r.size),
  entryPrice: num(r.entry_price),
  marginUsdc: Number(r.margin_usdc),
  leverage: Number(r.leverage),
  perpSeq: r.perp_seq === null || r.perp_seq === undefined ? null : BigInt(r.perp_seq as string),
  openedAt: secs(r.opened_at),
  feesUsdc: Number(r.fees_usdc),
  signal: (r.signal as Record<string, unknown>) ?? {},
});

const toOrder = (r: Row): OrderRow => ({
  id: Number(r.id),
  intent: r.intent as string,
  owner: r.owner as string,
  positionId: num(r.position_id),
  market: r.market as string,
  action: r.action as OrderRow["action"],
  side: r.side as Side,
  size: Number(r.size),
  worstPrice: Number(r.worst_price),
  leverage: Number(r.leverage),
  status: r.status as OrderRow["status"],
  attempts: Number(r.attempts),
  signature: (r.signature as string | null) ?? null,
  reason: (r.reason as string | null) ?? null,
  createdAt: secs(r.created_at) ?? 0,
});

const toFollow = (r: Row): FollowRow => ({
  id: Number(r.id),
  follower: r.follower as string,
  leader: r.leader as string,
  settings: withFollowDefaults(r.settings as FollowSettings),
  status: r.status as FollowRow["status"],
  closingOut: Boolean(r.closing_out),
  createdAt: secs(r.created_at) ?? 0,
});

export class ExecutorDb {
  constructor(readonly sql: Sql) {}

  async killSwitch(): Promise<{ engaged: boolean; reason: string | null }> {
    const rows = await this.sql<{ value: { engaged: boolean; reason?: string | null } }[]>`SELECT value FROM autopilot_control WHERE key = 'kill'`;
    return { engaged: rows[0]?.value.engaged ?? false, reason: rows[0]?.value.reason ?? null };
  }

  // Rules ---------------------------------------------------------------------------------------

  /** Enabled rules, and paused or stopped ones that still hold a position to manage. */
  async rulesToRun(): Promise<RuleRow[]> {
    const rows = await this.sql<Row[]>`
      SELECT r.id, r.owner, r.rule, r.status, r.route FROM autopilot_rules r
       WHERE r.status = 'enabled'
          OR (r.status IN ('paused', 'stopped') AND EXISTS (SELECT 1 FROM autopilot_positions p WHERE p.rule_id = r.id AND p.status IN ('opening', 'open', 'closing')))
       ORDER BY r.id`;
    return rows.map((r) => ({ id: Number(r.id), owner: r.owner as string, rule: r.rule as Rule, status: r.status as RuleStatus, route: r.route as Route }));
  }

  /** Pauses a rule that is still enabled (an owner's stop or pause since it was read stays); false when it was not. */
  async pauseRule(id: number, reason: string): Promise<boolean> {
    const rows = await this.sql`UPDATE autopilot_rules SET status = 'paused', status_reason = ${reason}, updated_at = now() WHERE id = ${id} AND status = 'enabled' RETURNING id`;
    return rows.length > 0;
  }

  /** Pauses every enabled rule an account runs through its session; returns their ids. */
  async pauseSessionRules(owner: string, reason: string): Promise<number[]> {
    const rows = await this.sql<{ id: string }[]>`
      UPDATE autopilot_rules SET status = 'paused', status_reason = ${reason}, updated_at = now()
       WHERE owner = ${owner} AND route = 'session' AND status = 'enabled' RETURNING id`;
    return rows.map((r) => Number(r.id));
  }

  async ruleRoute(id: number): Promise<Route | null> {
    const rows = await this.sql<{ route: Route }[]>`SELECT route FROM autopilot_rules WHERE id = ${id}`;
    return rows[0]?.route ?? null;
  }

  async positionCount(ruleId: number): Promise<number> {
    const rows = await this.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM autopilot_positions WHERE rule_id = ${ruleId}`;
    return rows[0]?.n ?? 0;
  }

  async lastExitAt(ruleId: number): Promise<number | null> {
    const rows = await this.sql<{ at: Date | null }[]>`SELECT max(closed_at) AS at FROM autopilot_positions WHERE rule_id = ${ruleId} AND status = 'closed'`;
    return secs(rows[0]?.at);
  }

  /** Realized PnL of a rule's or a follow's closed positions during the UTC day of `nowSec`. */
  async realizedToday(where: { ruleId?: number; followId?: number }, nowSec: number): Promise<number> {
    const dayStart = Math.floor(nowSec / 86_400) * 86_400;
    const rows = await this.sql<{ pnl: number | null }[]>`
      SELECT sum(pnl_usdc)::float8 AS pnl FROM autopilot_positions
       WHERE status = 'closed' AND closed_at >= ${ts(dayStart)}
         AND (${where.ruleId ?? null}::bigint IS NULL OR rule_id = ${where.ruleId ?? null})
         AND (${where.followId ?? null}::bigint IS NULL OR follow_id = ${where.followId ?? null})`;
    return rows[0]?.pnl ?? 0;
  }

  /** Failed orders of a rule since its last order that did not fail. */
  async consecutiveFailures(ruleId: number): Promise<number> {
    const rows = await this.sql<{ status: string }[]>`
      SELECT o.status FROM autopilot_orders o JOIN autopilot_positions p ON p.id = o.position_id
       WHERE p.rule_id = ${ruleId} AND o.status IN ('filled', 'unfilled', 'failed') ORDER BY o.id DESC LIMIT 20`;
    let n = 0;
    for (const r of rows) {
      if (r.status !== "failed") break;
      n++;
    }
    return n;
  }

  // Attention and smart money -------------------------------------------------------------------

  /** A trend's mirrored index points from the last one at or before the window's start up to `nowSec` (the newest listing of its identifier). */
  async attention(identifier: string, nowSec: number, windowSec: number): Promise<Array<{ t: number; v: number }>> {
    const listings = listingsOf(identifier);
    const synced = await this.sql<{ trend_id: string; identifier: string }[]>`SELECT trend_id, identifier FROM index_sync WHERE identifier = ANY(${this.sql.array(listings)})`;
    synced.sort((a, b) => listings.indexOf(b.identifier) - listings.indexOf(a.identifier));
    const trendId = synced[0]?.trend_id ?? identifier;
    const start = nowSec - windowSec;
    const rows = await this.sql<{ observed_at: string; points: number }[]>`
      SELECT observed_at, points FROM index_points
       WHERE trend_id = ${trendId} AND observed_at <= ${nowSec}
         AND observed_at >= COALESCE((SELECT max(observed_at) FROM index_points WHERE trend_id = ${trendId} AND observed_at <= ${start}), ${start})
       ORDER BY observed_at`;
    return rows.map((r) => ({ t: Number(r.observed_at), v: r.points }));
  }

  /** The newest Nansen smart-money net flow (USD, 24 h) of a trend no older than `maxAgeSec`, or null. */
  async latestNetflow(identifier: string, nowSec: number, maxAgeSec: number): Promise<number | null> {
    const rows = await this.sql<{ value: number }[]>`
      SELECT value FROM measurements
       WHERE identifier = ANY(${this.sql.array(listingsOf(identifier))}) AND source = 'nansen' AND metric = 'netflow_usd'
         AND observed_at > ${ts(nowSec - maxAgeSec)} AND observed_at <= ${ts(nowSec)}
       ORDER BY observed_at DESC LIMIT 1`;
    return rows[0]?.value ?? null;
  }

  // Grants --------------------------------------------------------------------------------------

  /** Active grants for `sessionKey` (the executor's key). */
  async activeGrants(sessionKey: string): Promise<GrantRow[]> {
    const rows = await this.sql<{ owner: string; session_key: string; valid_until: string; allowed: number; daily_cap: string }[]>`
      SELECT owner, session_key, valid_until, allowed, daily_cap FROM autopilot_grants WHERE status = 'active' AND session_key = ${sessionKey} ORDER BY owner`;
    return rows.map((r) => ({ owner: r.owner, sessionKey: r.session_key, validUntil: Number(r.valid_until), allowed: r.allowed, dailyCap: BigInt(r.daily_cap) }));
  }

  /** An account's grant whatever its status, or null. */
  async grant(owner: string): Promise<(GrantRow & { status: string }) | null> {
    const rows = await this.sql<{ owner: string; session_key: string; status: string; valid_until: string; allowed: number; daily_cap: string }[]>`
      SELECT owner, session_key, status, valid_until, allowed, daily_cap FROM autopilot_grants WHERE owner = ${owner}`;
    const r = rows[0];
    return r ? { owner: r.owner, sessionKey: r.session_key, status: r.status, validUntil: Number(r.valid_until), allowed: r.allowed, dailyCap: BigInt(r.daily_cap) } : null;
  }

  /** Ends a grant, but only while it is active for `sessionKey`: a grant renewed or switched since it was read stays. `reason` is shown to the owner. */
  async endGrant(owner: string, sessionKey: string, status: "revoked" | "expired", reason: string | null = null): Promise<boolean> {
    const rows = await this.sql`
      UPDATE autopilot_grants SET status = ${status}, status_reason = ${reason}, updated_at = now() WHERE owner = ${owner} AND session_key = ${sessionKey} AND status = 'active' RETURNING owner`;
    return rows.length > 0;
  }

  /** Whether the daily-cap notice for `owner` until `until` is already in the audit log. */
  async capNoticed(owner: string, until: number): Promise<boolean> {
    const rows = await this.sql`
      SELECT 1 FROM autopilot_audit WHERE owner = ${owner} AND event = 'daily_cap_reached' AND detail->>'until' = ${String(until)} AND at > now() - interval '2 days' LIMIT 1`;
    return rows.length > 0;
  }

  // Positions -----------------------------------------------------------------------------------

  /** The live (not closed or failed) position of a rule. */
  async rulePosition(ruleId: number): Promise<PositionRow | null> {
    const rows = await this.sql<Row[]>`SELECT * FROM autopilot_positions WHERE rule_id = ${ruleId} AND status IN ('opening', 'open', 'closing') ORDER BY id DESC LIMIT 1`;
    return rows[0] ? toPosition(rows[0]) : null;
  }

  /** Positions with no order in flight, to check against the chain. */
  async openPositions(): Promise<PositionRow[]> {
    return (await this.sql<Row[]>`SELECT * FROM autopilot_positions WHERE status = 'open' ORDER BY id`).map(toPosition);
  }

  async position(id: number): Promise<PositionRow | null> {
    const rows = await this.sql<Row[]>`SELECT * FROM autopilot_positions WHERE id = ${id}`;
    return rows[0] ? toPosition(rows[0]) : null;
  }

  /** The request will take another number on the account (the one recorded was taken first). */
  async setPerpSeq(positionId: number, seq: bigint): Promise<void> {
    await this.sql`UPDATE autopilot_positions SET perp_seq = ${seq.toString()}, updated_at = now() WHERE id = ${positionId}`;
  }

  /** A position the chain closed without an order of ours (a liquidation, a retired trend's settlement, or the owner by hand). */
  async closedExternally(id: number, r: { exitPrice: number | null; pnlUsdc: number | null; feeUsdc: number; reason: string; at: number }): Promise<boolean> {
    const rows = await this.sql`
      UPDATE autopilot_positions SET status = 'closed', exit_price = ${r.exitPrice}, fees_usdc = fees_usdc + ${r.feeUsdc}, pnl_usdc = ${r.pnlUsdc},
             close_reason = ${r.reason}, closed_at = ${ts(r.at)}, updated_at = now()
       WHERE id = ${id} AND status IN ('open', 'closing') RETURNING id`;
    return rows.length > 0;
  }

  // Orders --------------------------------------------------------------------------------------

  /**
   * Starts an order idempotently: the intent is unique, so a retry finds the order it already
   * started instead of creating another. An opening creates its position, with the number its
   * request takes on the account, in the same transaction.
   */
  async startOrder(o: {
    intent: string;
    owner: string;
    market: string;
    action: OrderRow["action"];
    side: Side;
    size: number;
    worstPrice: number;
    leverage: number;
    reason: string;
    at: number;
    position: { existingId: number } | { ruleId: number | null; followId: number | null; signal: Record<string, unknown>; perpSeq: bigint; marginUsdc: number };
  }): Promise<{ order: OrderRow; created: boolean }> {
    const existing = await this.sql<Row[]>`SELECT * FROM autopilot_orders WHERE intent = ${o.intent}`;
    if (existing[0]) return { order: toOrder(existing[0]), created: false };
    return this.sql.begin(async (tx) => {
      let positionId: number;
      if ("existingId" in o.position) {
        positionId = o.position.existingId;
        await tx`UPDATE autopilot_positions SET status = 'closing', updated_at = now() WHERE id = ${positionId}`;
      } else {
        const p = o.position;
        const rows = await tx<{ id: string }[]>`
          INSERT INTO autopilot_positions (owner, rule_id, follow_id, market, side, status, size, margin_usdc, leverage, perp_seq, signal)
          VALUES (${o.owner}, ${p.ruleId}, ${p.followId}, ${o.market}, ${o.side}, 'opening', ${o.size}, ${p.marginUsdc}, ${o.leverage}, ${p.perpSeq.toString()}, ${tx.json(p.signal as never)})
          RETURNING id`;
        positionId = Number(rows[0]!.id);
      }
      const rows = await tx<Row[]>`
        INSERT INTO autopilot_orders (intent, owner, position_id, market, action, side, size, worst_price, leverage, reason, created_at)
        VALUES (${o.intent}, ${o.owner}, ${positionId}, ${o.market}, ${o.action}, ${o.side}, ${o.size}, ${o.worstPrice}, ${o.leverage}, ${o.reason}, ${ts(o.at)})
        RETURNING *`;
      return { order: toOrder(rows[0]!), created: true };
    });
  }

  /** The request landed on chain; the keeper fills it at the next report. */
  async orderSent(id: number, signature: string): Promise<void> {
    await this.sql`UPDATE autopilot_orders SET status = 'sent', signature = ${signature}, attempts = attempts + 1, error = NULL, updated_at = now() WHERE id = ${id}`;
  }

  /** An attempt that did not reach the chain; the order stays pending. Returns the attempts so far. */
  async orderRetry(id: number, error: string): Promise<number> {
    const rows = await this.sql<{ attempts: number }[]>`UPDATE autopilot_orders SET attempts = attempts + 1, error = ${error.slice(0, 500)}, updated_at = now() WHERE id = ${id} RETURNING attempts`;
    return rows[0]?.attempts ?? 0;
  }

  /** Orders placed for a position so far, so each new attempt gets its own intent. */
  async orderCount(positionId: number): Promise<number> {
    const rows = await this.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM autopilot_orders WHERE position_id = ${positionId}`;
    return rows[0]?.n ?? 0;
  }

  async openOrders(): Promise<OrderRow[]> {
    return (await this.sql<Row[]>`SELECT * FROM autopilot_orders WHERE status IN ('pending', 'sent') ORDER BY id`).map(toOrder);
  }

  /**
   * An order that ended without a fill: refused before it reached the chain, refunded by the keeper,
   * or failed. A new position ends with it; a close leaves the position open.
   */
  async orderEnded(o: OrderRow, status: "unfilled" | "failed", error: string, at: number, signature?: string | null): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`UPDATE autopilot_orders SET status = ${status}, signature = COALESCE(${signature ?? null}, signature), error = ${error.slice(0, 500)}, updated_at = ${ts(at)} WHERE id = ${o.id}`;
      if (o.positionId === null) return;
      if (o.action === "open") await tx`UPDATE autopilot_positions SET status = 'failed', close_reason = ${error.slice(0, 300)}, updated_at = now() WHERE id = ${o.positionId} AND status = 'opening'`;
      else await tx`UPDATE autopilot_positions SET status = 'open', updated_at = now() WHERE id = ${o.positionId} AND status = 'closing'`;
    });
  }

  /** The keeper filled an opening: the position holds what the chain shows. */
  async openFilled(o: OrderRow, f: { entryPrice: number; size: number; marginUsdc: number; feeUsdc: number; at: number }): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`UPDATE autopilot_orders SET status = 'filled', fill_price = ${f.entryPrice}, fill_size = ${f.size}, fee_usdc = ${f.feeUsdc}, error = NULL, updated_at = ${ts(f.at)} WHERE id = ${o.id}`;
      if (o.positionId === null) return;
      await tx`
        UPDATE autopilot_positions SET status = 'open', size = ${f.size}, entry_price = ${f.entryPrice}, margin_usdc = ${f.marginUsdc}, fees_usdc = fees_usdc + ${f.feeUsdc},
               opened_at = COALESCE(opened_at, ${ts(f.at)}), updated_at = now()
         WHERE id = ${o.positionId}`;
    });
  }

  /** The keeper filled a close: the position is closed with what the program paid out. */
  async closeFilled(o: OrderRow, f: { exitPrice: number; pnlUsdc: number; feeUsdc: number; at: number; reason: string }): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`UPDATE autopilot_orders SET status = 'filled', fill_price = ${f.exitPrice}, fill_size = size, fee_usdc = ${f.feeUsdc}, pnl_usdc = ${f.pnlUsdc}, error = NULL, updated_at = ${ts(f.at)} WHERE id = ${o.id}`;
      if (o.positionId === null) return;
      await tx`
        UPDATE autopilot_positions SET status = 'closed', exit_price = ${f.exitPrice}, pnl_usdc = ${f.pnlUsdc}, fees_usdc = fees_usdc + ${f.feeUsdc},
               close_reason = ${f.reason}, closed_at = ${ts(f.at)}, updated_at = now()
         WHERE id = ${o.positionId}`;
    });
  }

  async audit(owner: string, event: string, detail: Record<string, unknown>, ruleId: number | null = null, followId: number | null = null): Promise<void> {
    await this.sql`INSERT INTO autopilot_audit (owner, rule_id, follow_id, event, detail) VALUES (${owner}, ${ruleId}, ${followId}, ${event}, ${this.sql.json(detail as never)})`;
  }

  // Copy-trading --------------------------------------------------------------------------------

  /** Follows that copy now: active, with an active grant for `sessionKey`, and not being closed out. */
  async activeFollows(sessionKey: string): Promise<FollowRow[]> {
    const rows = await this.sql<Row[]>`
      SELECT f.id, f.follower, f.leader, f.settings, f.status, f.closing_out, f.created_at FROM follows f
        JOIN autopilot_grants g ON g.owner = f.follower AND g.status = 'active' AND g.session_key = ${sessionKey}
       WHERE f.status = 'active' AND NOT f.closing_out ORDER BY f.id`;
    return rows.map(toFollow);
  }

  /** Follows whose loss cap needs watching (active ones holding copies) or acting on (being closed out). */
  async followsToGuard(): Promise<FollowRow[]> {
    const rows = await this.sql<Row[]>`
      SELECT f.id, f.follower, f.leader, f.settings, f.status, f.closing_out, f.created_at FROM follows f
       WHERE f.closing_out
          OR (f.status = 'active' AND EXISTS (SELECT 1 FROM autopilot_positions p WHERE p.follow_id = f.id AND p.status IN ('opening', 'open', 'closing')))
       ORDER BY f.id`;
    return rows.map(toFollow);
  }

  /** Pauses an account's active follows; returns their ids. */
  async pauseFollowsOf(follower: string, reason: string): Promise<number[]> {
    const rows = await this.sql<{ id: string }[]>`
      UPDATE follows SET status = 'paused', status_reason = ${reason}, updated_at = now() WHERE follower = ${follower} AND status = 'active' RETURNING id`;
    return rows.map((r) => Number(r.id));
  }

  /** The live (not closed or failed) positions a follow copied, optionally in one trend. */
  async followPositions(followId: number, market?: string): Promise<PositionRow[]> {
    return (
      await this.sql<Row[]>`
        SELECT * FROM autopilot_positions WHERE follow_id = ${followId} AND status IN ('opening', 'open', 'closing')
           AND (${market ?? null}::text IS NULL OR market = ${market ?? null}) ORDER BY id`
    ).map(toPosition);
  }

  /** Orders placed for a follow so far, so each copy gets its own intent. */
  async followOrderCount(followId: number): Promise<number> {
    const rows = await this.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM autopilot_orders o JOIN autopilot_positions p ON p.id = o.position_id WHERE p.follow_id = ${followId}`;
    return rows[0]?.n ?? 0;
  }

  /** Pauses a follow at its loss cap and marks it for closing out; false when it already was. */
  async startCloseOut(id: number, reason: string): Promise<boolean> {
    const rows = await this.sql`UPDATE follows SET status = 'paused', status_reason = ${reason}, closing_out = true, updated_at = now() WHERE id = ${id} AND NOT closing_out RETURNING id`;
    return rows.length > 0;
  }

  /** A closed-out follow holds no copies any more. */
  async endCloseOut(id: number): Promise<void> {
    await this.sql`UPDATE follows SET closing_out = false, updated_at = now() WHERE id = ${id}`;
  }

  /** The last snapshot of a leader: whether one was ever taken, and the trends it held. */
  async leaderSnapshot(leader: string): Promise<{ seen: boolean; holdings: Map<string, Holding> }> {
    const rows = await this.sql<{ market: string; side: Side | null; size: number; margin_usdc: number; entry_price: number | null }[]>`
      SELECT market, side, size, margin_usdc, entry_price FROM leader_holdings WHERE leader = ${leader}`;
    const holdings = new Map(rows.filter((r) => r.side && r.size > 0).map((r) => [r.market, { side: r.side!, size: r.size, marginUsdc: r.margin_usdc, entryPrice: r.entry_price }]));
    return { seen: rows.length > 0, holdings };
  }

  /** Stores a leader's holdings per trend; a trend the leader left keeps a flat row. */
  async saveLeaderHoldings(leader: string, rows: ReadonlyArray<{ market: string; holding: Holding | null }>, at: number): Promise<void> {
    if (rows.length === 0) return;
    const values = rows.map((r) => ({
      leader,
      market: r.market,
      side: r.holding?.side ?? null,
      size: r.holding?.size ?? 0,
      margin_usdc: r.holding?.marginUsdc ?? 0,
      entry_price: r.holding?.entryPrice ?? null,
      seen_at: ts(at),
    }));
    await this.sql`
      INSERT INTO leader_holdings ${this.sql(values, "leader", "market", "side", "size", "margin_usdc", "entry_price", "seen_at")}
      ON CONFLICT (leader, market) DO UPDATE SET side = EXCLUDED.side, size = EXCLUDED.size, margin_usdc = EXCLUDED.margin_usdc, entry_price = EXCLUDED.entry_price, seen_at = EXCLUDED.seen_at`;
  }

  // Health --------------------------------------------------------------------------------------

  async stats(nowSec: number): Promise<{ rules: number; grants: number; follows: number; leaders: number; inFlight: number; today: { filled: number; unfilled: number; failed: number } }> {
    const dayStart = ts(Math.floor(nowSec / 86_400) * 86_400);
    const [r] = await this.sql<{ rules: number; grants: number; follows: number; leaders: number; in_flight: number; filled: number; unfilled: number; failed: number }[]>`
      SELECT
        (SELECT count(*)::int FROM autopilot_rules WHERE status = 'enabled') AS rules,
        (SELECT count(*)::int FROM autopilot_grants WHERE status = 'active') AS grants,
        (SELECT count(*)::int FROM follows WHERE status = 'active') AS follows,
        (SELECT count(DISTINCT leader)::int FROM follows WHERE status = 'active') AS leaders,
        (SELECT count(*)::int FROM autopilot_orders WHERE status IN ('pending', 'sent')) AS in_flight,
        (SELECT count(*)::int FROM autopilot_orders WHERE status = 'filled' AND updated_at >= ${dayStart}) AS filled,
        (SELECT count(*)::int FROM autopilot_orders WHERE status = 'unfilled' AND updated_at >= ${dayStart}) AS unfilled,
        (SELECT count(*)::int FROM autopilot_orders WHERE status = 'failed' AND updated_at >= ${dayStart}) AS failed`;
    return { rules: r!.rules, grants: r!.grants, follows: r!.follows, leaders: r!.leaders, inFlight: r!.in_flight, today: { filled: r!.filled, unfilled: r!.unfilled, failed: r!.failed } };
  }
}
