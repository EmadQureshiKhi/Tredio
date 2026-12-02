import { acceptableIndex, evaluate, MIN_MARGIN_USDC, openTerms, type Point, REFUND_REASONS, type RuleState, type Side, leverageBps } from "@tredio/autopilot";
import { type AccountView, type Chain, indexUnits, INDEX_SCALE, type PerpEvent, type PerpView, QTY_SCALE, type RegistryView, type SignerName, type TrendView, USDC_SCALE } from "./chain";
import type { ExecutorDb, OrderRow, PositionRow, RuleRow } from "./db";
import type { Log } from "./log";
import { ChainError } from "./send";
import { type ActionName, checkSession } from "./sessions";

/**
 * The Autopilot loop. Each tick it checks every grant's session on chain, finishes orders left in
 * flight, reconciles recorded positions with the chain, evaluates every running rule with the
 * shared engine and acts, then lets copy-trading mirror leaders.
 *
 * Every perp trade is a request the keeper fills at the next oracle report, so an order goes
 * pending (recorded, with the number its position takes on the account) -> sent (the request
 * landed) -> filled, or unfilled when the keeper refunds it. A position's number is its PDA seed,
 * so a request is never made twice: after a restart, the position account (or its events) says
 * whether the request landed. Every decision, order and failure lands in the audit log.
 */

export interface ExecutorOptions {
  /** How far past the index now an opening may fill, basis points. */
  openSlippageBps: number;
  /** Pause a rule after this many failed orders in a row. */
  maxConsecutiveFailures: number;
  /** Give up on an order after this many attempts that did not reach the chain. */
  maxAttempts: number;
  /** The environment's kill switch, on top of the admin switch. */
  killEnv: boolean;
  /** How old a Nansen reading may be and still count. */
  netflowMaxAgeSec: number;
  /** A pending order this old is checked against the chain and sent again if its request never landed. */
  pendingRecheckSec?: number;
  /** A sent request with nothing on chain this long after it was recorded has failed. */
  lostAfterSec?: number;
}

export interface ExecutorStatus {
  lastTickAt: number | null;
  lastTickMs: number;
  lastError: string | null;
  /** Ticks in a row that failed as a whole. */
  failingTicks: number;
  kill: { engaged: boolean; reason: string | null };
  rules: number;
  grants: number;
  ticks: number;
}

/** Who a trade is for: the account, the rule or follow behind it, and which session key signs. */
export interface Who {
  owner: string;
  ruleId: number | null;
  followId: number | null;
  signer: SignerName;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const money = (v: number) => `${v.toFixed(2)} USDC`;
const usdcUnits = (v: number) => BigInt(Math.round(v * USDC_SCALE));
const baseOf = (identifier: string) => identifier.replace(/\.[2-9]$/, "");

/** A trend's observations from two sources, one point per time (the chain's wins), oldest first. */
export function mergeSeries(db: readonly Point[], chain: readonly Point[]): Point[] {
  const by = new Map<number, number>();
  for (const p of db) by.set(p.t, p.v);
  for (const p of chain) by.set(p.t, p.v);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v }));
}

/** What one tick knows: the time, the kill switch, the registry, and accounts read once for all rules and copies. */
export class TickContext {
  private readonly accounts = new Map<string, Promise<AccountView | null>>();

  constructor(
    readonly nowSec: number,
    readonly kill: { engaged: boolean; reason: string | null },
    readonly registry: RegistryView,
    private readonly chain: Chain,
  ) {}

  /** The trend a rule or copy names: the newest listing of its base identifier, live ones first. */
  trend(identifier: string): TrendView | null {
    const base = baseOf(identifier);
    const matches = this.registry.trends.filter((t) => baseOf(t.identifier) === base);
    const live = matches.filter((t) => t.status !== "retired");
    return (live.length > 0 ? live : matches).sort((a, b) => b.number - a.number)[0] ?? null;
  }

  /** Each listed trend's index, by identifier. */
  marks(): Map<string, number> {
    return new Map(this.registry.trends.filter((t) => t.index > 0).map((t) => [t.identifier, t.index]));
  }

  account(owner: string): Promise<AccountView | null> {
    let a = this.accounts.get(owner);
    if (!a) {
      a = this.chain.account(owner);
      this.accounts.set(owner, a);
      a.catch(() => this.accounts.delete(owner));
    }
    return a;
  }

  /** A trade landed for `owner`: later reads this tick must see it. */
  changed(owner: string): void {
    this.accounts.delete(owner);
  }
}

export class Executor {
  readonly status: ExecutorStatus = { lastTickAt: null, lastTickMs: 0, lastError: null, failingTicks: 0, kill: { engaged: false, reason: null }, rules: 0, grants: 0, ticks: 0 };
  /** The last reason each rule waited, so the audit log records changes rather than every tick. */
  private readonly lastWait = new Map<number, string>();
  private tickErrors: string[] = [];

  constructor(
    readonly db: ExecutorDb,
    readonly chain: Chain,
    private readonly opts: ExecutorOptions,
    private readonly log: Log,
    private readonly afterRules?: (ctx: TickContext) => Promise<void>,
  ) {}

  async tick(nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
    const started = Date.now();
    this.tickErrors = [];
    try {
      const switched = await this.db.killSwitch();
      const kill = this.opts.killEnv ? { engaged: true, reason: switched.engaged ? switched.reason : "KILL_SWITCH is set on the executor" } : switched;
      this.status.kill = kill;
      const ctx = new TickContext(nowSec, kill, await this.chain.registry(nowSec), this.chain);

      await this.checkGrants(ctx).catch((e) => this.fail("grants", e, {}));
      for (const o of await this.db.openOrders()) await this.resolve(o, ctx).catch((e) => this.fail("resolve", e, { order: o.id }));
      await this.reconcile(ctx).catch((e) => this.fail("reconcile", e, {}));
      const rules = await this.db.rulesToRun();
      for (const r of rules) await this.runRule(r, ctx).catch((e) => this.fail("rule", e, { rule: r.id }));
      if (this.afterRules) await this.afterRules(ctx).catch((e) => this.fail("copy", e, {}));

      this.status.rules = rules.length;
      this.status.lastError = this.tickErrors[0] ?? null;
      this.status.failingTicks = 0;
    } catch (e) {
      this.status.lastError = message(e);
      this.status.failingTicks++;
      throw e;
    } finally {
      this.status.lastTickAt = nowSec;
      this.status.lastTickMs = Date.now() - started;
      this.status.ticks++;
    }
  }

  fail(where: string, e: unknown, fields: Record<string, unknown>): void {
    const m = `${where}: ${message(e).slice(0, 300)}`;
    this.tickErrors.push(m);
    this.log.error({ ...fields, err: m }, `autopilot ${where} failed`);
  }

  // Sessions ------------------------------------------------------------------------------------

  /** Every active grant for the executor's key, checked against its account on chain: one that is gone or expired ends. */
  private async checkGrants(ctx: TickContext): Promise<void> {
    const key = this.chain.sessionKey("executor");
    if (!key) return;
    const grants = await this.db.activeGrants(key);
    this.status.grants = grants.length;
    for (const g of grants) {
      const check = checkSession(await ctx.account(g.owner), key, ctx.nowSec, { action: "perpOrder", outflow: 0n });
      if (!check.ok && check.end) await this.endGrant(g.owner, key, check.end, check.reason);
    }
  }

  /** Ends an account's grant with why, and pauses the rules and follows that traded through it. */
  async endGrant(owner: string, key: string, status: "revoked" | "expired", reason: string): Promise<void> {
    if (!(await this.db.endGrant(owner, key, status, reason))) return;
    const why = `Paused: ${reason}. Grant Autopilot access again to resume.`;
    const rules = await this.db.pauseSessionRules(owner, why);
    const follows = await this.db.pauseFollowsOf(owner, why);
    await this.db.audit(owner, "grant_ended", { status, reason, sessionKey: key, pausedRules: rules, pausedFollows: follows });
    for (const id of rules) await this.db.audit(owner, "rule_paused", { reason: why, by: "autopilot" }, id);
    this.log.warn({ owner, status, reason, rules, follows }, "grant ended");
  }

  /**
   * Re-checks the session `who` trades through on chain, right before a send. Returns why the trade
   * cannot go out (and ends the grant when its session is gone, expired or no longer allows the
   * action; a spent daily cap only waits for the next UTC day), or null with the account read.
   */
  async authorize(who: Who, ctx: TickContext, need: { action: ActionName; outflow: bigint }): Promise<{ account: AccountView } | { skip: string }> {
    const key = this.chain.sessionKey(who.signer);
    if (!key) return { skip: who.signer === "bot" ? "the bot's session key is not configured on the executor" : "the executor has no session key configured" };
    ctx.changed(who.owner);
    const account = await ctx.account(who.owner);
    const check = checkSession(account, key, ctx.nowSec, need);
    if (check.ok) return { account: account! };
    if (check.end) {
      if (who.signer === "executor") await this.endGrant(who.owner, key, check.end, check.reason);
      return { skip: check.reason };
    }
    await this.capReached(who.owner, check.until, check.reason);
    return { skip: check.reason };
  }

  /** Records once that an account's session cap is spent until `until` (the next UTC day). */
  private async capReached(owner: string, until: number, reason: string): Promise<void> {
    if (await this.db.capNoticed(owner, until)) return;
    await this.db.audit(owner, "daily_cap_reached", { until, reason });
    this.log.info({ owner, until }, "session daily cap reached");
  }

  // Rules ---------------------------------------------------------------------------------------

  private whoOf(r: RuleRow): Who {
    return { owner: r.owner, ruleId: r.id, followId: null, signer: r.route === "bot" ? "bot" : "executor" };
  }

  private async runRule(r: RuleRow, ctx: TickContext): Promise<void> {
    const who = this.whoOf(r);
    if (who.signer === "executor") {
      const key = this.chain.sessionKey("executor");
      const g = await this.db.grant(r.owner);
      if (!key || g?.status !== "active" || g.sessionKey !== key) return this.wait(r, "no active Autopilot grant for this executor's key");
    }
    const pos = await this.db.rulePosition(r.id);
    // An order is in flight for it; resolve() settles it first.
    if (pos && pos.status !== "open") return;
    // Paused and stopped rules only manage the position they hold.
    if (!pos && r.status !== "enabled") return;
    const trend = ctx.trend(r.rule.trend);
    if (!trend) {
      if (!pos) return this.halt(r, `${r.rule.trend} is not listed in the registry`);
      return this.wait(r, `${r.rule.trend} is no longer listed; the keeper settles its perps`);
    }
    if (trend.status === "retired" && !pos) return this.halt(r, `${trend.identifier} is retired`);
    const price = trend.index;
    const windowSec = r.rule.entry.windowMin * 60;
    const attention = mergeSeries(await this.db.attention(trend.identifier, ctx.nowSec, windowSec), trend.history);
    const netflow = await this.db.latestNetflow(trend.identifier, ctx.nowSec, this.opts.netflowMaxAgeSec);
    const state: RuleState = {
      position:
        pos && pos.entryPrice !== null && pos.openedAt !== null
          ? { side: pos.side, entryPrice: pos.entryPrice, size: pos.size, marginUsdc: pos.marginUsdc, leverage: pos.leverage, openedAt: pos.openedAt }
          : null,
      realizedTodayUsdc: await this.db.realizedToday({ ruleId: r.id }, ctx.nowSec),
      lastExitAt: await this.db.lastExitAt(r.id),
      // The owner's stop and the kill switch close the position now (the engine's `kill` exit);
      // a pause manages it to its exit. Openings below wait while the kill switch is engaged.
      killed: r.status === "stopped" || ctx.kill.engaged,
    };
    if (ctx.kill.engaged && !state.position) return this.wait(r, `Autopilot is halted${ctx.kill.reason ? `: ${ctx.kill.reason}` : ""}`);
    const d = evaluate(r.rule, state, { now: ctx.nowSec, price, attention, netflowUsd: netflow });
    if (d.action === "wait") return this.wait(r, d.reason);
    if (d.action === "hold") return this.wait(r, `holding: ${d.reason}`);

    if (d.action === "close") {
      if (!pos) return;
      await this.db.audit(r.owner, "exit_signal", { reason: d.reason, movePct: d.movePct, index: price }, r.id);
      const busy = await this.closePerp(who, pos, d.reason, ctx);
      if (busy) return this.wait(r, `exit signal (${d.reason}), but ${busy}`);
      this.lastWait.delete(r.id);
      return;
    }

    if (r.status !== "enabled") return;
    const n = (await this.db.positionCount(r.id)) + 1;
    const skip = await this.openPerp(who, trend, { side: d.side, marginUsdc: d.marginUsdc, leverage: d.leverage, intent: `rule:${r.id}:open:${n}`, reason: d.reason, signal: { ...d.signal, index: price } }, ctx);
    if (skip) return this.wait(r, `entry signal (${d.reason}), but ${skip}`);
    this.lastWait.delete(r.id);
  }

  private async wait(r: RuleRow, reason: string): Promise<void> {
    if (this.lastWait.get(r.id) === reason) return;
    this.lastWait.set(r.id, reason);
    await this.db.audit(r.owner, "waiting", { reason }, r.id);
  }

  /** A rule that cannot open: paused with the reason (the owner must act). */
  private async halt(r: RuleRow, reason: string): Promise<void> {
    if (r.status !== "enabled") return this.wait(r, reason);
    if (await this.db.pauseRule(r.id, reason)) {
      await this.db.audit(r.owner, "rule_paused", { reason, by: "autopilot" }, r.id);
      this.log.warn({ rule: r.id, reason }, "rule paused");
    }
  }

  // Orders --------------------------------------------------------------------------------------

  /**
   * Opens a perp for `who` on `trend`: records the order and its position, then sends the request.
   * Returns why it cannot go out now, or null once it is recorded (sent, or left to retry).
   * `worstPrice` (index points) tightens the acceptable index below the executor's own slippage.
   */
  async openPerp(
    who: Who,
    trend: TrendView,
    o: { side: Side; marginUsdc: number; leverage: number; worstPrice?: number; intent: string; reason: string; signal: Record<string, unknown> },
    ctx: TickContext,
  ): Promise<string | null> {
    if (ctx.kill.engaged) return `Autopilot is halted${ctx.kill.reason ? `: ${ctx.kill.reason}` : ""}`;
    if (trend.status !== "active") return `${trend.identifier} is ${trend.status}: its perp takes no new positions`;
    if (!trend.tradable) return `${trend.identifier}'s index is stale until the next oracle report`;
    if (trend.catchingUp[o.side]) return `${trend.identifier}'s index is still catching up a clamped move; ${o.side} openings wait`;
    const terms = openTerms(o.marginUsdc, o.leverage, trend.index);
    if (terms.netMarginUsdc < MIN_MARGIN_USDC) return `a ${money(o.marginUsdc)} margin is below the program's ${MIN_MARGIN_USDC} USDC minimum after the fee`;
    const margin = usdcUnits(o.marginUsdc);
    const auth = await this.authorize(who, ctx, { action: "perpOrder", outflow: margin });
    if ("skip" in auth) return auth.skip;
    if (auth.account.usdc < margin) return `the account holds ${money(Number(auth.account.usdc) / USDC_SCALE)}, below the ${money(o.marginUsdc)} this opening needs`;
    if (auth.account.openPerps >= 32) return "the account holds the program's 32 perp positions";
    const own = acceptableIndex("open", o.side, trend.index, this.opts.openSlippageBps / 100);
    const worst = o.worstPrice === undefined ? own : o.side === "long" ? Math.min(own, o.worstPrice) : Math.max(own, o.worstPrice);
    const { order, created } = await this.db.startOrder({
      intent: o.intent,
      owner: who.owner,
      market: trend.identifier,
      action: "open",
      side: o.side,
      size: terms.size,
      worstPrice: worst,
      leverage: o.leverage,
      reason: o.reason,
      at: ctx.nowSec,
      position: { ruleId: who.ruleId, followId: who.followId, signal: o.signal, perpSeq: auth.account.perpSeq, marginUsdc: o.marginUsdc },
    });
    if (!created) return null;
    await this.db.audit(who.owner, "entry_signal", { reason: o.reason, signal: o.signal, index: trend.index, marginUsdc: o.marginUsdc, leverage: o.leverage, acceptableIndex: worst, perpSeq: auth.account.perpSeq.toString() }, who.ruleId, who.followId);
    await this.submitOpen(order, who, trend, ctx);
    return null;
  }

  /** Sends a recorded opening, taking the account's next number if another request took the recorded one. */
  private async submitOpen(o: OrderRow, who: Who, trend: TrendView, ctx: TickContext): Promise<void> {
    const p = await this.db.position(o.positionId!);
    if (!p || p.perpSeq === null) return this.ended(o, who, "failed", "the order has no position", ctx);
    let seq = p.perpSeq;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const signature = await this.chain.requestOpen(who.signer, {
          owner: who.owner,
          seq,
          trendNumber: trend.number,
          slot: trend.slot,
          isLong: o.side === "long",
          margin: usdcUnits(p.marginUsdc),
          leverageBps: leverageBps(o.leverage),
          acceptableIndex: indexUnits(o.worstPrice, o.side === "long"),
        });
        return this.sent(o, who, signature, { perpSeq: seq.toString(), trend: trend.identifier });
      } catch (e) {
        const err = e instanceof ChainError ? e : new ChainError(message(e), "Unavailable", true);
        if ((err.code === "AccountInUse" || err.code === "ConstraintSeeds") && attempt === 0) {
          // Another request took the number first: take the account's next one.
          ctx.changed(who.owner);
          const account = await ctx.account(who.owner);
          if (!account || account.perpSeq === seq) return this.refused(o, who, err, ctx);
          seq = account.perpSeq;
          await this.db.setPerpSeq(p.id, seq);
          continue;
        }
        return this.refused(o, who, err, ctx);
      }
    }
  }

  /**
   * Closes a live position with an unbounded acceptable index (an exit is never refunded back into
   * the position). Returns why it cannot go out now, or null once it is recorded.
   */
  async closePerp(who: Who, p: PositionRow, reason: string, ctx: TickContext): Promise<string | null> {
    if (p.perpSeq === null) return "the position has no number on the account";
    const auth = await this.authorize(who, ctx, { action: "perpOrder", outflow: 0n });
    if ("skip" in auth) return auth.skip;
    const n = await this.db.orderCount(p.id);
    const { order, created } = await this.db.startOrder({
      intent: `position:${p.id}:close:${n + 1}`,
      owner: who.owner,
      market: p.market,
      action: "close",
      side: p.side,
      size: p.size,
      worstPrice: 0,
      leverage: p.leverage,
      reason,
      at: ctx.nowSec,
      position: { existingId: p.id },
    });
    if (created) await this.submitClose(order, who, p.perpSeq, ctx);
    return null;
  }

  private async submitClose(o: OrderRow, who: Who, seq: bigint, ctx: TickContext): Promise<void> {
    try {
      const signature = await this.chain.requestClose(who.signer, { owner: who.owner, seq, acceptableIndex: indexUnits(acceptableIndex("close", o.side, 0, null), o.side === "short") });
      await this.sent(o, who, signature, { perpSeq: seq.toString() });
    } catch (e) {
      await this.refused(o, who, e instanceof ChainError ? e : new ChainError(message(e), "Unavailable", true), ctx);
    }
  }

  private async sent(o: OrderRow, who: Who, signature: string, detail: Record<string, unknown>): Promise<void> {
    await this.db.orderSent(o.id, signature);
    await this.db.audit(who.owner, "order_sent", { orderId: o.id, action: o.action, side: o.side, market: o.market, acceptableIndex: o.worstPrice, signature, ...detail }, who.ruleId, who.followId);
    this.log.info({ order: o.id, intent: o.intent, action: o.action, owner: who.owner, signature }, "request sent");
  }

  /** A send that did not go through: kept for a retry when the chain was not reached, otherwise ended with the program's reason. */
  private async refused(o: OrderRow, who: Who, err: ChainError, ctx: TickContext): Promise<void> {
    if (err.code === "NotConfirmed" && err.signature) return this.sent(o, who, err.signature, { unconfirmed: true });
    if (err.retryable) {
      const attempts = await this.db.orderRetry(o.id, err.message);
      await this.db.audit(who.owner, "order_retry", { orderId: o.id, attempts, error: err.message }, who.ruleId, who.followId);
      if (attempts >= this.opts.maxAttempts) await this.ended(o, who, "failed", `gave up after ${attempts} attempts: ${err.message}`, ctx);
      return;
    }
    if (err.code === "DailyCapReached") {
      const until = (Math.floor(ctx.nowSec / 86_400) + 1) * 86_400;
      await this.capReached(who.owner, until, "the program refused the trade: the session's daily cap is spent");
      return this.ended(o, who, "unfilled", "the session's daily cap is spent until the next UTC day", ctx, err.signature);
    }
    if (err.code === "SessionExpired" || err.code === "NotAuthorized" || err.code === "ActionNotAllowed") {
      // The session changed between the check and the send: the next check ends the grant with the reason.
      await this.authorize(who, ctx, { action: "perpOrder", outflow: 0n });
      return this.ended(o, who, "unfilled", `the program refused the session: ${err.code}`, ctx, err.signature);
    }
    // Market conditions that pass with the next report are not failures of the rule.
    const transient = ["IndexStale", "TrendNotActive", "NotOpen", "Paused"].includes(err.code);
    return this.ended(o, who, transient ? "unfilled" : "failed", err.message, ctx, err.signature);
  }

  private async ended(o: OrderRow, who: Who, status: "unfilled" | "failed", error: string, ctx: TickContext, signature?: string | null): Promise<void> {
    await this.db.orderEnded(o, status, error, ctx.nowSec, signature);
    await this.db.audit(who.owner, `order_${status}`, { orderId: o.id, action: o.action, side: o.side, market: o.market, error, signature: signature ?? o.signature }, who.ruleId, who.followId);
    this.log.info({ order: o.id, intent: o.intent, status, error }, "order ended");
    if (status === "failed" && who.ruleId !== null && (await this.db.consecutiveFailures(who.ruleId)) >= this.opts.maxConsecutiveFailures) {
      const reason = `${this.opts.maxConsecutiveFailures} orders failed in a row: ${error}`;
      if (await this.db.pauseRule(who.ruleId, reason)) await this.db.audit(o.owner, "rule_paused", { reason, by: "autopilot" }, who.ruleId);
    }
  }

  // Resolution ----------------------------------------------------------------------------------

  private async whoOfOrder(o: OrderRow, p: PositionRow | null): Promise<Who> {
    const signer: SignerName = p?.ruleId && (await this.db.ruleRoute(p.ruleId)) === "bot" ? "bot" : "executor";
    return { owner: o.owner, ruleId: p?.ruleId ?? null, followId: p?.followId ?? null, signer };
  }

  /** Finishes an order left in flight: confirms its request landed, then settles it from the position on chain. */
  private async resolve(o: OrderRow, ctx: TickContext): Promise<void> {
    const p = o.positionId !== null ? await this.db.position(o.positionId) : null;
    const who = await this.whoOfOrder(o, p);
    if (!p || p.perpSeq === null) return this.ended(o, who, "failed", "the order has no position", ctx);
    const perp = (await this.chain.perps([{ account: o.owner, seq: p.perpSeq }]))[0] ?? null;
    if (o.status === "pending") {
      if (ctx.nowSec - o.createdAt < (this.opts.pendingRecheckSec ?? 90)) return;
      // Did the request land before the executor stopped? The position account, or its events, say.
      const events = await this.chain.perpEvents(o.owner, p.perpSeq);
      const close = o.action !== "open";
      const request = [...events].reverse().find((e) => e.kind === "requested" && e.close === close);
      const landed = close ? perp?.state === "pending_close" || (perp === null && request !== undefined) : perp !== null || request !== undefined;
      if (!landed) {
        if (!close) {
          const trend = ctx.trend(o.market);
          if (!trend || !trend.tradable) return this.ended(o, who, "unfilled", `${o.market} is not open for new positions now`, ctx);
          const auth = await this.authorize(who, ctx, { action: "perpOrder", outflow: usdcUnits(p.marginUsdc) });
          if ("skip" in auth) return this.ended(o, who, "unfilled", auth.skip, ctx);
          if (auth.account.perpSeq !== p.perpSeq) await this.db.setPerpSeq(p.id, auth.account.perpSeq);
          return this.submitOpen(o, who, trend, ctx);
        }
        if (perp === null) return this.ended(o, who, "unfilled", "the position is no longer on chain", ctx);
        const auth = await this.authorize(who, ctx, { action: "perpOrder", outflow: 0n });
        if ("skip" in auth) return this.ended(o, who, "unfilled", auth.skip, ctx);
        return this.submitClose(o, who, p.perpSeq, ctx);
      }
      await this.sent(o, who, request?.signature ?? "unknown", { perpSeq: p.perpSeq.toString(), found: "on chain after a restart" });
      o = { ...o, status: "sent" };
    }
    return o.action === "open" ? this.settleOpen(o, p, perp, who, ctx) : this.settleClose(o, p, perp, who, ctx);
  }

  private async settleOpen(o: OrderRow, p: PositionRow, perp: PerpView | null, who: Who, ctx: TickContext): Promise<void> {
    if (perp?.state === "pending_open") return;
    if (perp) return this.openFilled(o, p, { qty: perp.qty, margin: perp.margin, entryIndex: perp.entryIndex, at: perp.openedAt || ctx.nowSec }, who);
    const events = await this.chain.perpEvents(o.owner, p.perpSeq!);
    const opened = events.find((e) => e.kind === "opened");
    const refunded = events.find((e) => e.kind === "refunded");
    if (refunded && refunded.kind === "refunded" && !opened) {
      return this.ended(o, who, "unfilled", `refunded: ${REFUND_REASONS[refunded.reason] ?? `reason ${refunded.reason}`}`, ctx, refunded.signature);
    }
    if (opened && opened.kind === "opened") {
      await this.openFilled(o, p, { qty: opened.qty, margin: opened.margin, entryIndex: opened.entryIndex, at: opened.at ?? ctx.nowSec }, who);
      // Gone already: closed or liquidated before this tick saw it open.
      const position = await this.db.position(p.id);
      if (position) await this.closedFromEvents(position, events, ctx);
      return;
    }
    if (ctx.nowSec - o.createdAt > (this.opts.lostAfterSec ?? 900)) return this.ended(o, who, "failed", "the request is not on chain", ctx);
  }

  private async openFilled(o: OrderRow, p: PositionRow, f: { qty: bigint; margin: bigint; entryIndex: bigint; at: number }, who: Who): Promise<void> {
    const marginUsdc = Number(f.margin) / USDC_SCALE;
    const feeUsdc = Math.max(0, p.marginUsdc - marginUsdc);
    const entry = Number(f.entryIndex) / INDEX_SCALE;
    const size = Number(f.qty) / QTY_SCALE;
    await this.db.openFilled(o, { entryPrice: entry, size, marginUsdc, feeUsdc, at: f.at });
    await this.db.audit(o.owner, "order_filled", { orderId: o.id, action: "open", side: o.side, market: o.market, entryIndex: entry, size, marginUsdc, feeUsdc, perpSeq: p.perpSeq?.toString() }, who.ruleId, who.followId);
    this.log.info({ order: o.id, intent: o.intent, entry, size }, "opening filled");
  }

  private async settleClose(o: OrderRow, p: PositionRow, perp: PerpView | null, who: Who, ctx: TickContext): Promise<void> {
    if (perp?.state === "pending_close") return;
    if (perp?.state === "open") {
      const events = await this.chain.perpEvents(o.owner, p.perpSeq!);
      const refunded = [...events].reverse().find((e) => e.kind === "refunded");
      const why = refunded?.kind === "refunded" ? REFUND_REASONS[refunded.reason] ?? `reason ${refunded.reason}` : "the keeper refused it";
      return this.ended(o, who, "unfilled", `the close was refunded: ${why}`, ctx, refunded?.signature);
    }
    const events = await this.chain.perpEvents(o.owner, p.perpSeq!);
    const closed = events.find((e) => e.kind === "closed");
    if (closed && closed.kind === "closed") {
      const exit = Number(closed.exitIndex) / INDEX_SCALE;
      const pnl = Number(closed.payout) / USDC_SCALE - p.marginUsdc - p.feesUsdc;
      const fee = Number(closed.fee) / USDC_SCALE;
      await this.db.closeFilled(o, { exitPrice: exit, pnlUsdc: pnl, feeUsdc: fee, at: closed.at ?? ctx.nowSec, reason: closed.retired ? "settled" : (o.reason ?? "close") });
      await this.db.audit(o.owner, "order_filled", { orderId: o.id, action: "close", side: o.side, market: o.market, exitIndex: exit, pnlUsdc: pnl, feeUsdc: fee, payoutUsdc: Number(closed.payout) / USDC_SCALE, signature: closed.signature }, who.ruleId, who.followId);
      this.log.info({ order: o.id, intent: o.intent, exit, pnl }, "close filled");
      return;
    }
    const liquidated = events.find((e) => e.kind === "liquidated");
    if (liquidated) {
      await this.ended(o, who, "unfilled", "the position was liquidated before the close filled", ctx, liquidated.signature);
      const position = await this.db.position(p.id);
      if (position) await this.closedFromEvents(position, events, ctx);
      return;
    }
    if (ctx.nowSec - o.createdAt > (this.opts.lostAfterSec ?? 900)) return this.ended(o, who, "failed", "the position is gone and no close is on chain", ctx);
  }

  // Reconciliation ------------------------------------------------------------------------------

  /** Positions the chain closed without an order of ours: liquidations, retired trends' settlements, and the owner's own closes. */
  private async reconcile(ctx: TickContext): Promise<void> {
    const open = (await this.db.openPositions()).filter((p) => p.perpSeq !== null);
    if (open.length === 0) return;
    const perps = await this.chain.perps(open.map((p) => ({ account: p.owner, seq: p.perpSeq! })));
    for (let i = 0; i < open.length; i++) {
      if (perps[i]) continue;
      const p = open[i]!;
      await this.closedFromEvents(p, await this.chain.perpEvents(p.owner, p.perpSeq!), ctx).catch((e) => this.fail("reconcile", e, { position: p.id }));
    }
  }

  /** Records how a position that is gone from the chain ended, from its events. */
  private async closedFromEvents(p: PositionRow, events: PerpEvent[], ctx: TickContext): Promise<void> {
    const closed = events.find((e) => e.kind === "closed");
    const liquidated = events.find((e) => e.kind === "liquidated");
    let r: { exitPrice: number | null; pnlUsdc: number | null; feeUsdc: number; reason: string; at: number; signature: string | null };
    if (closed?.kind === "closed") {
      r = {
        exitPrice: Number(closed.exitIndex) / INDEX_SCALE,
        pnlUsdc: Number(closed.payout) / USDC_SCALE - p.marginUsdc - p.feesUsdc,
        feeUsdc: Number(closed.fee) / USDC_SCALE,
        reason: closed.retired ? "settled at the retired trend's final index" : "closed outside Autopilot",
        at: closed.at ?? ctx.nowSec,
        signature: closed.signature,
      };
    } else if (liquidated?.kind === "liquidated") {
      r = { exitPrice: Number(liquidated.exitIndex) / INDEX_SCALE, pnlUsdc: -(p.marginUsdc + p.feesUsdc), feeUsdc: 0, reason: "liquidated", at: liquidated.at ?? ctx.nowSec, signature: liquidated.signature };
    } else return;
    if (await this.db.closedExternally(p.id, r)) {
      await this.db.audit(p.owner, "position_closed_externally", { positionId: p.id, market: p.market, ...r }, p.ruleId, p.followId);
      this.log.warn({ position: p.id, owner: p.owner, reason: r.reason }, "position closed outside Autopilot");
    }
  }
}
