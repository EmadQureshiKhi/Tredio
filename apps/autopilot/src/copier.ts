import { type Change, diffHolding, type Holding, holdingsOf, lossCapReached, MAX_LEVERAGE, mirror, openPnl, positionsToClose } from "@tredio/autopilot";
import { type Chain, INDEX_SCALE, QTY_SCALE, USDC_SCALE } from "./chain";
import type { ExecutorDb, FollowRow, PositionRow } from "./db";
import type { Executor, TickContext, Who } from "./executor";
import type { Log } from "./log";

/**
 * Copy-trading. A leader is another trading account (its open attention perps, read from the
 * chain) or a paid signals channel (`signals:<identity>`, its signals added up into positions).
 * Each tick it first enforces loss caps, then snapshots every followed leader's holdings per trend,
 * diffs them against the last snapshot (`leader_holdings`) and turns each change into orders for
 * every follower with `mirror()`, within the follow's own caps and its slippage from the index and
 * from the leader's fill. Perps open and close whole: an increase opens another copy, a decrease
 * closes whole copies newest first, and a close closes them all. A leader's first snapshot is only
 * recorded: positions opened before anyone followed are not copied. A copy whose leader has left
 * the trend is closed again on every tick until it is gone, so a missed snapshot or a refunded close
 * never leaves a follower holding the leader's exit.
 */

/** What leaders hold, per trend. */
export interface LeaderSource {
  holdings(leader: string): Promise<Map<string, Holding>>;
}

const money = (v: number) => `${v < 0 ? "-" : ""}${Math.abs(v).toFixed(2)} USDC`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A trading account's open perps as copy-trading diffs them (pending requests are not positions yet). */
export function accountLeaders(chain: Chain): LeaderSource {
  return {
    holdings: async (leader) => {
      const open = (await chain.perpsOf(leader)).filter((p) => p.state !== "pending_open");
      const rows = await Promise.all(
        open.map(async (p) => ({
          market: await chain.identifierOf(p.trendNumber),
          side: p.isLong ? ("long" as const) : ("short" as const),
          size: Number(p.qty) / QTY_SCALE,
          marginUsdc: Number(p.margin) / USDC_SCALE,
          entryPrice: p.entryIndex > 0n ? Number(p.entryIndex) / INDEX_SCALE : null,
        })),
      );
      return holdingsOf(rows);
    },
  };
}

const asHolding = (ps: readonly PositionRow[]): Holding | null => {
  const open = ps.filter((p) => p.status === "open" && p.size > 0);
  if (open.length === 0) return null;
  const size = open.reduce((a, p) => a + p.size, 0);
  const priced = open.filter((p) => p.entryPrice !== null);
  const cost = priced.reduce((a, p) => a + p.entryPrice! * p.size, 0);
  const pricedSize = priced.reduce((a, p) => a + p.size, 0);
  return { side: open[0]!.side, size, marginUsdc: open.reduce((a, p) => a + p.marginUsdc, 0), entryPrice: pricedSize > 0 ? cost / pricedSize : null };
};

export class Copier {
  constructor(
    private readonly db: ExecutorDb,
    private readonly executor: Executor,
    private readonly leaders: LeaderSource,
    private readonly log: Log,
  ) {}

  async tick(ctx: TickContext): Promise<void> {
    await this.guard(ctx).catch((e) => this.executor.fail("copy loss caps", e, {}));
    const key = this.executor.chain.sessionKey("executor");
    if (!key) return;
    const follows = await this.db.activeFollows(key);
    if (follows.length === 0) return;
    const byLeader = new Map<string, FollowRow[]>();
    for (const f of follows) byLeader.set(f.leader, [...(byLeader.get(f.leader) ?? []), f]);
    for (const [leader, followers] of byLeader) {
      await this.copyLeader(leader, followers, ctx).catch((e) => this.executor.fail("leader snapshot", e, { leader }));
    }
  }

  private async copyLeader(leader: string, followers: FollowRow[], ctx: TickContext): Promise<void> {
    const now = await this.leaders.holdings(leader);
    const before = await this.db.leaderSnapshot(leader);
    const markets = [...new Set([...before.holdings.keys(), ...now.keys()])].sort();
    // The snapshot is stored before anything is copied: a crash mid-copy misses a change rather than copying it twice.
    // The first snapshot also records every listed trend, so "seen" holds even for a flat leader.
    const rows = before.seen ? markets : [...new Set([...markets, ...ctx.registry.trends.map((t) => t.identifier)])];
    await this.db.saveLeaderHoldings(leader, rows.map((m) => ({ market: m, holding: now.get(m) ?? null })), ctx.nowSec);
    if (before.seen) {
      const marks = ctx.marks();
      for (const m of markets) {
        const changes = diffHolding(m, before.holdings.get(m) ?? null, now.get(m) ?? null, marks.get(m) ?? 0);
        for (const change of changes) {
          await this.db.audit(leader, "leader_trade", { change });
          for (const f of followers) await this.copy(f, change, ctx).catch((e) => this.executor.fail("copy", e, { follow: f.id }));
        }
      }
    }
    for (const f of followers) await this.sweep(f, now, ctx).catch((e) => this.executor.fail("copy sweep", e, { follow: f.id }));
  }

  private async skip(f: FollowRow, change: Change | { market: string }, reason: string): Promise<void> {
    await this.db.audit(f.follower, "copy_skipped", { change, reason }, null, f.id);
  }

  private who(f: FollowRow): Who {
    return { owner: f.follower, ruleId: null, followId: f.id, signer: "executor" };
  }

  private async copy(f: FollowRow, change: Change, ctx: TickContext): Promise<void> {
    const opening = change.kind === "open" || change.kind === "increase";
    if (opening && ctx.kill.engaged) return this.skip(f, change, `Autopilot is halted${ctx.kill.reason ? `: ${ctx.kill.reason}` : ""}`);
    const copies = await this.db.followPositions(f.id, change.market);
    // An order is in flight for one of these copies; the executor settles it first, and the sweep catches up.
    if (copies.some((p) => p.status !== "open")) return this.skip(f, change, "an order for this copy is still in flight");
    const held = asHolding(copies);
    const trend = ctx.trend(change.market);
    const order = mirror(change, f.settings, held, {
      price: trend?.index ?? 0,
      realizedTodayUsdc: await this.db.realizedToday({ followId: f.id }, ctx.nowSec),
      openPnlUsdc: openPnl(await this.db.followPositions(f.id), ctx.marks()),
      maxLeverage: MAX_LEVERAGE,
    });
    if (order.action === "skip") return this.skip(f, change, order.reason);
    if (order.action === "reduce") {
      const closing = positionsToClose(copies, order.size);
      if (closing.length === 0) return this.skip(f, change, "the leader reduced by less than one whole copy; the copies stay until the leader goes further");
      for (const p of closing) {
        const why = await this.executor.closePerp(this.who(f), p, change.kind === "close" ? "leader_close" : "leader_decrease", ctx);
        if (why) await this.skip(f, change, why);
      }
      return;
    }
    if (!trend) return this.skip(f, change, `${change.market} is not listed`);
    const seq = (await this.db.followOrderCount(f.id)) + 1;
    const why = await this.executor.openPerp(
      this.who(f),
      trend,
      { side: order.side, marginUsdc: order.marginUsdc, leverage: order.leverage, worstPrice: order.worstPrice, intent: `follow:${f.id}:${change.market}:${seq}`, reason: `copied ${change.kind} of ${f.leader}`, signal: { leader: f.leader, change, acceptableIndex: order.worstPrice } },
      ctx,
    );
    if (why) await this.skip(f, change, why);
  }

  /** Closes copies the leader no longer backs (it left the trend or flipped), again each tick until they are gone. */
  private async sweep(f: FollowRow, leaderNow: Map<string, Holding>, ctx: TickContext): Promise<void> {
    const orphans = (await this.db.followPositions(f.id)).filter((p) => p.status === "open" && leaderNow.get(p.market)?.side !== p.side);
    for (const p of orphans) await this.executor.closePerp(this.who(f), p, "leader_exit", ctx);
  }

  /**
   * Loss caps. A follow whose open copies are down its cap together is paused and closed out: each
   * open copy is closed, and closes that are refunded go out again on the next tick until none is
   * left. Closing out goes on through the kill switch, a pause or an unfollow, since it only ever
   * reduces risk.
   */
  private async guard(ctx: TickContext): Promise<void> {
    const marks = ctx.marks();
    for (const f of await this.db.followsToGuard()) {
      try {
        const live = await this.db.followPositions(f.id);
        if (!f.closingOut) {
          const pnl = openPnl(live, marks);
          if (!lossCapReached(f.settings, pnl)) continue;
          const reason = `Paused at your loss cap: open copies were down ${money(-pnl)} (cap ${money(f.settings.maxOpenLossUsdc)}), so Autopilot closed them.`;
          if (!(await this.db.startCloseOut(f.id, reason))) continue;
          await this.db.audit(f.follower, "copy_loss_cap", { leader: f.leader, openPnlUsdc: pnl, capUsdc: f.settings.maxOpenLossUsdc, positions: live.length }, null, f.id);
          this.log.warn({ follow: f.id, follower: f.follower, openPnlUsdc: pnl, capUsdc: f.settings.maxOpenLossUsdc }, "copy loss cap reached");
        }
        if (live.length === 0) {
          await this.db.endCloseOut(f.id);
          continue;
        }
        // An order in flight is settled by the executor first.
        for (const p of live.filter((x) => x.status === "open")) await this.executor.closePerp(this.who(f), p, "loss_cap", ctx);
      } catch (e) {
        this.log.error({ follow: f.id, err: message(e) }, "copy loss cap check failed");
      }
    }
  }
}
