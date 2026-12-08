import { type AccountLabel, rankingNeeds, type Standing } from "@tredio/sdk";
import type { Sql } from "./db";

/**
 * Reads Tredio's indexer (apps/indexer, its own Postgres schema): track records, the trader
 * leaderboard, an account's trade history across products, each series' average-cost book, and
 * per-trend volume, open interest and holders. Live balances come from the chain; this is the
 * history. Trends are referred to by number there and by identifier here, joined through
 * `trends`. Statistics count people only: accounts labelled as the team's house liquidity or demo
 * traders (`label <> 0`) are left out, and every account answer says its label. The trader
 * leaderboard may also list the demo traders (label 2), each row carrying its label so the app tags
 * it; the house never ranks.
 */

const USDC = 1e6;
const POINTS = 1e6;
const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const usdc = (raw: unknown) => num(raw) / USDC;
const points = (raw: unknown) => (raw === null || raw === undefined ? null : Number(raw) / POINTS);
const secs = (d: Date | string | null | undefined) => (d ? Math.floor(new Date(d).getTime() / 1000) : null);

/** Perp statuses: closed for good (with a payout), and holding open interest. */
export const CLOSED_PERP = ["closed", "settled", "liquidated"] as const;
export const OPEN_PERP = ["open", "pending_close"] as const;

export type { AccountLabel };

export interface AccountSummary {
  account: string;
  /** wallet or passkey; null for an account the indexer saw act before it saw it open. */
  kind: "wallet" | "passkey" | null;
  isPasskey: boolean;
  /** The owning wallet (wallet accounts). */
  wallet: string | null;
  label: AccountLabel;
  createdAt: number | null;
  firstSeenAt: number;
  lastActiveAt: number | null;
  outcomeHoldingCount: number;
  coinHoldingCount: number;
  perpOpenPositionCount: number;
  openOrderCount: number;
  /** USDC credited to the account as a surfacer and not yet claimed. */
  curationClaimableUsdc: number;
  stats: {
    volumeUsdc: number;
    realizedPnlUsdc: number;
    perProduct: { outcome: number; perp: number; coin: number };
    feesPaidUsdc: number;
    tradeCount: number;
    closedTrades: number;
    wins: number;
    losses: number;
    winRate: number;
    bestTradeUsdc: number | null;
    worstTradeUsdc: number | null;
    liquidations: number;
    /** UTC days the account traded on. */
    activeDays: number;
  };
}

export interface Activity {
  kind: "perp" | "coin" | "outcome";
  identifier: string | null;
  label: string;
  side: string;
  status: string;
  amountUsdc: number | null;
  pnlUsdc: number | null;
  /** Attention perps only: entry and exit index points. */
  entry: number | null;
  exit: number | null;
  at: number;
  /** The transaction signature that carried it, for an explorer link. */
  tx: string | null;
}

/** A series the account holds Up or Down of, with the indexer's average-cost book of each side (raw, 6 decimals). */
export interface OutcomeHoldingRow {
  series: number;
  trend: string | null;
  window: number;
  openedAt: number;
  expiry: number;
  /** Points. */
  openingIndex: number;
  outcome: "open" | "up" | "down" | "void";
  settlementIndex: number | null;
  upBalance: string;
  downBalance: string;
  upPosition: string;
  downPosition: string;
  upCostBasis: string;
  downCostBasis: string;
  upRealizedPnl: string;
  downRealizedPnl: string;
  /** Block time (seconds) of the last flow applied to each side. */
  upUpdatedAt: number;
  downUpdatedAt: number;
}

export interface TraderRow {
  account: string;
  label: AccountLabel;
  realizedPnlUsdc: number;
  volumeUsdc: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  /** UTC days the account traded on. */
  activeDays: number;
  /** Clears the record the rankings ask for (the SDK's RANKED) and trades mostly with unrelated accounts. */
  ranked: boolean;
  /** What a trader below the bar still needs (empty once ranked on record). */
  needs: ReturnType<typeof rankingNeeds>;
  /** Most of its book volume was with accounts opened from its own network: not ranked, whatever its record. */
  related: boolean;
}

/** A book trade share with related accounts above this keeps a trader off the ranking. */
export const RELATED_SHARE = 0.5;

export interface TrendStats {
  volumeUsdc: number;
  volume24hUsdc: number;
  tradeCount: number;
  traderCount: number;
  holderCount: number;
  perpLongOpenInterestUsdc: number;
  perpShortOpenInterestUsdc: number;
  perpOpenPositionCount: number;
  curationEarnedUsdc: number;
  coin: { stage: string; spotUsdc: number; reserveUsdc: number; graduatedAt: number | null } | null;
  /** The team's labelled demo traders on this trend, apart: the figures above count people only. */
  demo: { volumeUsdc: number; volume24hUsdc: number; tradeCount: number; traderCount: number };
}

export interface IndexerProgress {
  /** Each followed program's cursor. */
  programs: Array<{ program: string; slot: number | null; syncedSlot: number | null; syncedAt: number | null }>;
  /** The slot every program is held up to (the lowest), and when that was last true (ms). */
  syncedSlot: number | null;
  syncedAt: number | null;
  eventsProcessed: number;
}

export interface IndexedOracle {
  lastRun: { runId: number; updated: number; rejected: number; signers: number; at: number; signature: string } | null;
  /** Unix seconds of the newest series settlement. */
  lastSettlementAt: number | null;
  settlements24h: number;
}

interface Flow {
  side: "up" | "down" | "set";
  tokens: string;
  usdc: string;
  at: Date;
}

/**
 * The average-cost book of one side from its flows, oldest first: buys add their USDC to the
 * cost, sells take out the cost of what they sold at the average and realize the difference. A
 * complete set splits its USDC evenly between its Up and Down.
 */
export function averageCost(flows: readonly Flow[], side: "up" | "down"): { position: bigint; cost: bigint; realized: bigint; updatedAt: number } {
  let position = 0n;
  let cost = 0n;
  let realized = 0n;
  let updatedAt = 0;
  for (const f of flows) {
    if (f.side !== side && f.side !== "set") continue;
    const tokens = BigInt(f.tokens);
    // A set's USDC covers both sides.
    const value = f.side === "set" ? BigInt(f.usdc) / 2n : BigInt(f.usdc);
    if (tokens > 0n) {
      position += tokens;
      cost += -value;
    } else if (tokens < 0n) {
      const sold = -tokens > position ? position : -tokens;
      const removed = position > 0n ? (cost * sold) / position : 0n;
      position -= sold;
      cost -= removed;
      realized += value - removed;
    } else realized += value;
    updatedAt = Math.max(updatedAt, Math.floor(f.at.getTime() / 1000));
  }
  return { position, cost, realized, updatedAt };
}

export class IndexerReader {
  constructor(
    private readonly sql: Sql,
    private readonly schema = "indexer",
  ) {}

  private t(name: string) {
    return this.sql(`${this.schema}.${name}`);
  }

  /** People only: an account the indexer labelled as the team's house or bot is left out. */
  private person(column: string) {
    return this.sql`NOT EXISTS (SELECT 1 FROM ${this.t("accounts")} lbl WHERE lbl.account = ${this.sql.unsafe(column)} AND lbl.label <> 0)`;
  }

  /** The team's labelled demo traders (label 2) only. */
  private demoOnly(column: string) {
    return this.sql`EXISTS (SELECT 1 FROM ${this.t("accounts")} lbl WHERE lbl.account = ${this.sql.unsafe(column)} AND lbl.label = 2)`;
  }

  /** People and the team's labelled demo traders (label 2): only the house (label 1) is left out. */
  private personOrDemo(column: string) {
    return this.sql`NOT EXISTS (SELECT 1 FROM ${this.t("accounts")} lbl WHERE lbl.account = ${this.sql.unsafe(column)} AND lbl.label NOT IN (0, 2))`;
  }

  async progress(): Promise<IndexerProgress | null> {
    const rows = await this.sql<{ program: string; slot: string | null; synced_slot: string | null; synced_at: Date | null }[]>`
      SELECT program, slot, synced_slot, synced_at FROM ${this.t("cursor")} ORDER BY program`;
    if (rows.length === 0) return null;
    const [n] = await this.sql<{ n: string }[]>`SELECT count(*) AS n FROM ${this.t("events")}`;
    const programs = rows.map((r) => ({ program: r.program, slot: r.slot === null ? null : Number(r.slot), syncedSlot: r.synced_slot === null ? null : Number(r.synced_slot), syncedAt: r.synced_at ? r.synced_at.getTime() : null }));
    const synced = programs.filter((p) => p.syncedSlot !== null && p.syncedAt !== null);
    return {
      programs,
      syncedSlot: synced.length === programs.length ? Math.min(...synced.map((p) => p.syncedSlot!)) : null,
      syncedAt: synced.length === programs.length ? Math.min(...synced.map((p) => p.syncedAt!)) : null,
      eventsProcessed: num(n?.n),
    };
  }

  async oracle(nowSec = Math.floor(Date.now() / 1000)): Promise<IndexedOracle> {
    const [run] = await this.sql<{ run_id: string; updated: number; rejected: number; signers: number; observed_at: Date; signature: string }[]>`
      SELECT run_id, updated, rejected, signers, observed_at, signature FROM ${this.t("oracle_runs")} ORDER BY run_id DESC LIMIT 1`;
    const [s] = await this.sql<{ last: Date | null; n: number }[]>`
      SELECT max(settled_at) AS last, count(*) FILTER (WHERE settled_at > to_timestamp(${nowSec - 86_400}))::int AS n FROM ${this.t("series")} WHERE settled_at IS NOT NULL`;
    return {
      lastRun: run ? { runId: Number(run.run_id), updated: run.updated, rejected: run.rejected, signers: run.signers, at: secs(run.observed_at)!, signature: run.signature } : null,
      lastSettlementAt: secs(s?.last ?? null),
      settlements24h: s?.n ?? 0,
    };
  }

  /** Trading accounts by who runs them (label 0 a person, 1 the house market maker, 2 the team's demo traders and test accounts). */
  async accountsByLabel(): Promise<{ people: number; house: number; demo: number }> {
    const rows = await this.sql<{ label: number; n: string }[]>`SELECT label, count(*) AS n FROM ${this.t("accounts")} GROUP BY label`;
    const of = (label: number) => num(rows.find((r) => Number(r.label) === label)?.n);
    return { people: of(0), house: of(1), demo: of(2) };
  }

  /** Labels of `accounts` (0 for one the indexer has not seen open). */
  async labels(accounts: readonly string[]): Promise<Map<string, AccountLabel>> {
    if (accounts.length === 0) return new Map();
    const rows = await this.sql<{ account: string; label: number }[]>`SELECT account, label FROM ${this.t("accounts")} WHERE account = ANY(${this.sql.array([...accounts])})`;
    return new Map(rows.map((r) => [r.account, r.label as AccountLabel]));
  }

  async account(account: string): Promise<AccountSummary | null> {
    const [a] = await this.sql<{ account: string; kind: "wallet" | "passkey" | null; wallet: string | null; label: number; opened_at: Date | null; first_seen: Date }[]>`
      SELECT account, kind, wallet, label, opened_at, first_seen FROM ${this.t("accounts")} WHERE account = ${account}`;
    const [counts] = await this.sql<{ outcomes: number; coins: number; perps: number; orders: number; liquidations: number; earned: string | null; claimed: string | null; last: Date | null }[]>`
      SELECT
        (SELECT count(*)::int FROM ${this.t("outcome_holdings")} WHERE account = ${account} AND (up > 0 OR down > 0)) AS outcomes,
        (SELECT count(*)::int FROM ${this.t("coin_balances")} WHERE account = ${account} AND balance > 0) AS coins,
        (SELECT count(*)::int FROM ${this.t("perp_positions")} WHERE owner = ${account} AND status IN ('open', 'pending_close')) AS perps,
        (SELECT count(*)::int FROM ${this.t("book_orders")} WHERE owner = ${account} AND status = 'open') AS orders,
        (SELECT count(*)::int FROM ${this.t("perp_positions")} WHERE owner = ${account} AND status = 'liquidated') AS liquidations,
        (SELECT sum(amount) FROM ${this.t("curation")} WHERE surfacer = ${account}) AS earned,
        (SELECT sum(amount) FROM ${this.t("curation_claims")} WHERE account = ${account}) AS claimed,
        (SELECT max(at) FROM (
           SELECT max(at) AS at FROM ${this.t("outcome_flows")} WHERE account = ${account}
           UNION ALL SELECT max(coalesce(closed_at, opened_at, requested_at)) FROM ${this.t("perp_positions")} WHERE owner = ${account}
           UNION ALL SELECT max(at) FROM ${this.t("coin_trades")} WHERE trader = ${account}
           UNION ALL SELECT max(at) FROM ${this.t("deposits")} WHERE account = ${account}) x) AS last`;
    const [trades, days] = await Promise.all([this.closedTrades(account), this.activeDays([account])]);
    if (!a && trades.length === 0 && (counts?.outcomes ?? 0) === 0 && (counts?.perps ?? 0) === 0 && !counts?.last) return null;
    const [vol] = await this.sql<{ outcome: string | null; perp: string | null; coin: string | null; fees: string | null; n: number }[]>`
      SELECT
        (SELECT sum(abs(usdc)) FROM ${this.t("outcome_flows")} WHERE account = ${account} AND kind IN ('take', 'fill')) AS outcome,
        (SELECT sum(margin) FROM ${this.t("perp_positions")} WHERE owner = ${account} AND margin IS NOT NULL) AS perp,
        (SELECT sum(usdc) FROM ${this.t("coin_trades")} WHERE trader = ${account}) AS coin,
        (SELECT coalesce(sum(fee_open), 0) + coalesce(sum(fee_close), 0) FROM ${this.t("perp_positions")} WHERE owner = ${account}) AS fees,
        ((SELECT count(*) FROM ${this.t("outcome_flows")} WHERE account = ${account} AND kind IN ('take', 'fill')) +
         (SELECT count(*) FROM ${this.t("perp_positions")} WHERE owner = ${account} AND opened_at IS NOT NULL) +
         (SELECT count(*) FROM ${this.t("coin_trades")} WHERE trader = ${account}))::int AS n`;
    const pnl = trades.map((t) => t.pnl);
    const wins = pnl.filter((p) => p > 0).length;
    const losses = pnl.filter((p) => p < 0).length;
    const per = { outcome: 0, perp: 0, coin: 0 };
    for (const t of trades) per[t.kind] += t.pnl;
    return {
      account,
      kind: a?.kind ?? null,
      isPasskey: a?.kind === "passkey",
      wallet: a?.kind === "wallet" ? a.wallet : null,
      label: (a?.label ?? 0) as AccountLabel,
      createdAt: secs(a?.opened_at ?? null),
      firstSeenAt: secs(a?.first_seen ?? counts?.last ?? null) ?? 0,
      lastActiveAt: secs(counts?.last ?? null),
      outcomeHoldingCount: counts?.outcomes ?? 0,
      coinHoldingCount: counts?.coins ?? 0,
      perpOpenPositionCount: counts?.perps ?? 0,
      openOrderCount: counts?.orders ?? 0,
      curationClaimableUsdc: Math.max(0, usdc(counts?.earned) - usdc(counts?.claimed)),
      stats: {
        volumeUsdc: usdc(vol?.outcome) + usdc(vol?.perp) + usdc(vol?.coin),
        realizedPnlUsdc: pnl.reduce((x, y) => x + y, 0),
        perProduct: per,
        feesPaidUsdc: usdc(vol?.fees),
        tradeCount: vol?.n ?? 0,
        closedTrades: trades.length,
        wins,
        losses,
        winRate: wins + losses > 0 ? wins / (wins + losses) : 0,
        bestTradeUsdc: pnl.length > 0 ? Math.max(...pnl) : null,
        worstTradeUsdc: pnl.length > 0 ? Math.min(...pnl) : null,
        liquidations: counts?.liquidations ?? 0,
        activeDays: days.get(account) ?? 0,
      },
    };
  }

  /** Closed trades with realized PnL (USDC): perps closed, settled or liquidated (payout less all the USDC put in), and settled outcome series. */
  private async closedTrades(account: string): Promise<Array<{ kind: "perp" | "outcome" | "coin"; pnl: number }>> {
    const perps = await this.sql<{ pnl: string }[]>`
      SELECT coalesce(payout, 0) - coalesce(requested_margin, margin + coalesce(fee_open, 0)) AS pnl
        FROM ${this.t("perp_positions")} WHERE owner = ${account} AND status IN ('closed', 'settled', 'liquidated')`;
    const outcomes = await this.sql<{ net: string }[]>`
      SELECT sum(f.usdc) AS net FROM ${this.t("outcome_flows")} f JOIN ${this.t("series")} s ON s.id = f.series
       WHERE f.account = ${account} AND s.outcome <> 'open' GROUP BY f.series`;
    return [...perps.map((p) => ({ kind: "perp" as const, pnl: usdc(p.pnl) })), ...outcomes.map((o) => ({ kind: "outcome" as const, pnl: usdc(o.net) }))];
  }

  async activity(account: string, limit: number): Promise<Activity[]> {
    const [perps, coins, flows] = await Promise.all([
      this.sql<{
        identifier: string | null;
        is_long: boolean;
        status: string;
        requested_margin: string | null;
        margin: string | null;
        payout: string | null;
        fee_open: string | null;
        entry_index: string | null;
        exit_index: string | null;
        requested_at: Date | null;
        opened_at: Date | null;
        closed_at: Date | null;
        refunded_at: Date | null;
        request_signature: string | null;
        open_signature: string | null;
        close_signature: string | null;
      }[]>`
        SELECT t.identifier, p.is_long, p.status, p.requested_margin, p.margin, p.payout, p.fee_open, p.entry_index, p.exit_index,
               p.requested_at, p.opened_at, p.closed_at, p.refunded_at, p.request_signature, p.open_signature, p.close_signature
          FROM ${this.t("perp_positions")} p LEFT JOIN ${this.t("trends")} t ON t.number = p.trend
         WHERE p.owner = ${account} ORDER BY coalesce(p.closed_at, p.refunded_at, p.opened_at, p.requested_at) DESC NULLS LAST LIMIT ${limit}`,
      this.sql<{ identifier: string | null; is_buy: boolean; usdc: string; coins: string; at: Date; signature: string }[]>`
        SELECT t.identifier, c.is_buy, c.usdc, c.coins, c.at, c.signature FROM ${this.t("coin_trades")} c LEFT JOIN ${this.t("trends")} t ON t.number = c.trend
         WHERE c.trader = ${account} ORDER BY c.slot DESC LIMIT ${limit}`,
      this.sql<{ identifier: string | null; side: string; kind: string; tokens: string; usdc: string; at: Date; signature: string; outcome: string }[]>`
        SELECT t.identifier, f.side, f.kind, f.tokens, f.usdc, f.at, f.signature, s.outcome
          FROM ${this.t("outcome_flows")} f JOIN ${this.t("series")} s ON s.id = f.series LEFT JOIN ${this.t("trends")} t ON t.number = s.trend
         WHERE f.account = ${account} ORDER BY f.slot DESC, f.log_index DESC, f.leg DESC LIMIT ${limit}`,
    ]);
    const out: Activity[] = [
      ...perps.map((p): Activity => {
        const closed = (CLOSED_PERP as readonly string[]).includes(p.status);
        const putIn = p.requested_margin !== null ? usdc(p.requested_margin) : usdc(p.margin) + usdc(p.fee_open);
        return {
          kind: "perp",
          identifier: p.identifier,
          label: `${p.is_long ? "Long" : "Short"} attention perp`,
          side: p.is_long ? "long" : "short",
          status: p.status,
          amountUsdc: p.margin !== null ? usdc(p.margin) : putIn,
          pnlUsdc: closed ? usdc(p.payout) - putIn : null,
          entry: points(p.entry_index),
          exit: points(p.exit_index),
          at: secs(p.closed_at ?? p.refunded_at ?? p.opened_at ?? p.requested_at) ?? 0,
          tx: p.close_signature ?? p.open_signature ?? p.request_signature,
        };
      }),
      ...coins.map((t): Activity => ({
        kind: "coin",
        identifier: t.identifier,
        label: `${t.is_buy ? "Bought" : "Sold"} ${(num(t.coins) / USDC).toLocaleString("en-US", { maximumFractionDigits: 2 })} coins`,
        side: t.is_buy ? "buy" : "sell",
        status: "filled",
        amountUsdc: usdc(t.usdc),
        pnlUsdc: null,
        entry: null,
        exit: null,
        at: secs(t.at)!,
        tx: t.signature,
      })),
      ...flows.map((f): Activity => {
        const tokens = num(f.tokens) / USDC;
        const labels: Record<string, string> = {
          mint: "Minted complete sets",
          redeem: "Redeemed complete sets",
          winnings: "Redeemed winnings",
          take: tokens > 0 ? `Bought ${f.side.toUpperCase()}` : `Sold ${f.side.toUpperCase()}`,
          fill: tokens > 0 ? `Limit buy filled, ${f.side.toUpperCase()}` : `Limit sell filled, ${f.side.toUpperCase()}`,
        };
        return {
          kind: "outcome",
          identifier: f.identifier,
          label: labels[f.kind] ?? f.kind,
          side: f.side,
          status: f.outcome === "open" ? "open" : "settled",
          amountUsdc: Math.abs(usdc(f.usdc)),
          pnlUsdc: null,
          entry: null,
          exit: null,
          at: secs(f.at)!,
          tx: f.signature,
        };
      }),
    ];
    return out.sort((a, b) => b.at - a.at).slice(0, limit);
  }

  /** The account's resting book orders, newest first. */
  async openOrders(account: string): Promise<Array<{ series: number; seq: number; side: "up" | "down"; dir: "buy" | "sell"; tick: number; size: string; remaining: string; placedAt: number; tx: string }>> {
    const rows = await this.sql<{ series: string; seq: string; side: "up" | "down"; dir: "buy" | "sell"; tick: number; size: string; remaining: string; placed_at: Date; signature: string }[]>`
      SELECT series, seq, side, dir, tick, size, remaining, placed_at, signature FROM ${this.t("book_orders")}
       WHERE owner = ${account} AND status = 'open' ORDER BY placed_at DESC LIMIT 200`;
    return rows.map((r) => ({ series: Number(r.series), seq: Number(r.seq), side: r.side, dir: r.dir, tick: r.tick, size: String(r.size), remaining: String(r.remaining), placedAt: secs(r.placed_at)!, tx: r.signature }));
  }

  async outcomeHoldings(account: string): Promise<OutcomeHoldingRow[]> {
    const series = await this.sql<{ id: string; identifier: string | null; window_sec: number; opened_at: Date; expiry: Date; opening_index: string; outcome: OutcomeHoldingRow["outcome"]; settlement_index: string | null }[]>`
      SELECT s.id, t.identifier, s.window_sec, s.opened_at, s.expiry, s.opening_index, s.outcome, s.settlement_index
        FROM ${this.t("series")} s LEFT JOIN ${this.t("trends")} t ON t.number = s.trend
       WHERE s.id IN (SELECT series FROM ${this.t("outcome_holdings")} WHERE account = ${account} AND (up > 0 OR down > 0)
                      UNION SELECT series FROM ${this.t("outcome_flows")} WHERE account = ${account})
       ORDER BY s.expiry DESC LIMIT 200`;
    if (series.length === 0) return [];
    const ids = series.map((s) => s.id);
    const [balances, flows] = await Promise.all([
      this.sql<{ series: string; up: string; down: string }[]>`SELECT series, up, down FROM ${this.t("outcome_holdings")} WHERE account = ${account} AND series = ANY(${this.sql.array(ids)}::bigint[])`,
      this.sql<(Flow & { series: string })[]>`
        SELECT series, side, tokens, usdc, at FROM ${this.t("outcome_flows")} WHERE account = ${account} AND series = ANY(${this.sql.array(ids)}::bigint[]) ORDER BY slot, log_index, leg`,
    ]);
    return series.map((s) => {
      const bal = balances.find((b) => b.series === s.id);
      const mine = flows.filter((f) => f.series === s.id).map((f) => ({ ...f, tokens: String(f.tokens), usdc: String(f.usdc) }));
      const up = averageCost(mine, "up");
      const down = averageCost(mine, "down");
      return {
        series: Number(s.id),
        trend: s.identifier,
        window: s.window_sec,
        openedAt: secs(s.opened_at)!,
        expiry: secs(s.expiry)!,
        openingIndex: points(s.opening_index)!,
        outcome: s.outcome,
        settlementIndex: points(s.settlement_index),
        upBalance: String(bal?.up ?? "0"),
        downBalance: String(bal?.down ?? "0"),
        upPosition: up.position.toString(),
        downPosition: down.position.toString(),
        upCostBasis: up.cost.toString(),
        downCostBasis: down.cost.toString(),
        upRealizedPnl: up.realized.toString(),
        downRealizedPnl: down.realized.toString(),
        upUpdatedAt: up.updatedAt,
        downUpdatedAt: down.updatedAt,
      };
    });
  }

  /**
   * Traders by realized PnL (perps closed and outcome series settled), ranked ones first: those with
   * the record the SDK's RANKED asks for (closed trades, days with trades, volume), whose book trades
   * were not mostly with accounts opened from their own network (`networks` maps accounts to the
   * network that asked for their activation ticket; without it nothing counts as related). Below the
   * bar a trader is listed after the ranked ones, by PnL too, with what it still needs. People only,
   * unless `demo` also lists the team's demo traders (label 2) that have a record, in the room people
   * leave under `limit`; every row carries its account's label, and the house is always left out.
   */
  async traders(limit: number, networks?: (accounts: string[]) => Promise<Map<string, string>>, o: { demo?: boolean } = {}): Promise<TraderRow[]> {
    const who = o.demo ? this.personOrDemo("trades.account") : this.person("trades.account");
    const rows = await this.sql<{ account: string; label: number | null; pnl: string; volume: string; closed: number; wins: number; losses: number }[]>`
      WITH trades AS (
        SELECT owner AS account, coalesce(payout, 0) - coalesce(requested_margin, margin + coalesce(fee_open, 0)) AS pnl, coalesce(margin, 0) AS volume
          FROM ${this.t("perp_positions")} WHERE status IN ('closed', 'settled', 'liquidated')
        UNION ALL
        SELECT f.account, sum(f.usdc), coalesce(sum(abs(f.usdc)) FILTER (WHERE f.kind IN ('take', 'fill')), 0) FROM ${this.t("outcome_flows")} f
          JOIN ${this.t("series")} s ON s.id = f.series WHERE s.outcome <> 'open' GROUP BY f.account, f.series
      )
      SELECT account, (SELECT lbl.label FROM ${this.t("accounts")} lbl WHERE lbl.account = trades.account) AS label, sum(pnl) AS pnl, coalesce(sum(volume), 0) AS volume,
             count(*)::int AS closed, count(*) FILTER (WHERE pnl > 0)::int AS wins, count(*) FILTER (WHERE pnl < 0)::int AS losses
        FROM trades WHERE ${who} GROUP BY account ORDER BY sum(pnl) DESC LIMIT 500`;
    const accounts = rows.map((r) => r.account);
    const [days, related] = await Promise.all([this.activeDays(accounts), this.relatedShares(accounts, networks)]);
    const out = rows.map((r): TraderRow => {
      const record = { closedTrades: r.closed, activeDays: days.get(r.account) ?? 0, volumeUsdc: usdc(r.volume) };
      const needs = rankingNeeds(record);
      const isRelated = (related.get(r.account) ?? 0) > RELATED_SHARE;
      return {
        account: r.account,
        label: (r.label ?? 0) as AccountLabel,
        realizedPnlUsdc: usdc(r.pnl),
        volumeUsdc: record.volumeUsdc,
        closedTrades: r.closed,
        wins: r.wins,
        losses: r.losses,
        winRate: r.wins + r.losses > 0 ? r.wins / (r.wins + r.losses) : 0,
        activeDays: record.activeDays,
        ranked: needs.length === 0 && !isRelated,
        needs,
        related: isRelated,
      };
    });
    // Stable: within each group the PnL order of the query stands. A demo trader lists only once it has a
    // record (most label-2 accounts are the team's test accounts), and never takes a person's place: demo
    // rows fill only the room people leave under the limit.
    const people = out.filter((t) => t.label === 0).length;
    let room = Math.max(0, limit - people);
    const shown = out.filter((t) => t.label === 0 || (t.ranked && room-- > 0));
    return [...shown.filter((t) => t.ranked), ...shown.filter((t) => !t.ranked)].slice(0, limit);
  }

  /** UTC days each account traded on: outcome takes and fills, perps opened, coin trades. */
  async activeDays(accounts: readonly string[]): Promise<Map<string, number>> {
    if (accounts.length === 0) return new Map();
    const list = this.sql.array([...accounts]);
    const rows = await this.sql<{ account: string; days: number }[]>`
      SELECT account, count(DISTINCT d)::int AS days FROM (
        SELECT account, date_trunc('day', at AT TIME ZONE 'UTC') AS d FROM ${this.t("outcome_flows")} WHERE account = ANY(${list}) AND kind IN ('take', 'fill')
        UNION ALL SELECT owner, date_trunc('day', opened_at AT TIME ZONE 'UTC') FROM ${this.t("perp_positions")} WHERE owner = ANY(${list}) AND opened_at IS NOT NULL
        UNION ALL SELECT trader, date_trunc('day', at AT TIME ZONE 'UTC') FROM ${this.t("coin_trades")} WHERE trader = ANY(${list})
      ) x GROUP BY account`;
    return new Map(rows.map((r) => [r.account, r.days]));
  }

  /**
   * The share of each account's book volume traded against accounts from its own sign-up network:
   * a record built by trading with oneself through other accounts. Perps and coins trade against
   * the pool and the curve, so only the book has a counterparty to check.
   */
  private async relatedShares(accounts: readonly string[], networks?: (accounts: string[]) => Promise<Map<string, string>>): Promise<Map<string, number>> {
    if (!networks || accounts.length === 0) return new Map();
    const list = this.sql.array([...accounts]);
    const rows = await this.sql<{ me: string; other: string; usdc: string }[]>`
      SELECT me, other, sum(usdc) AS usdc FROM (
        SELECT taker AS me, maker AS other, usdc FROM ${this.t("book_trades")} WHERE taker = ANY(${list})
        UNION ALL SELECT maker, taker, usdc FROM ${this.t("book_trades")} WHERE maker = ANY(${list})
      ) x WHERE me <> other GROUP BY me, other`;
    if (rows.length === 0) return new Map();
    const net = await networks([...new Set(rows.flatMap((r) => [r.me, r.other]))]);
    const total = new Map<string, number>();
    const near = new Map<string, number>();
    for (const r of rows) {
      const v = Number(r.usdc);
      total.set(r.me, (total.get(r.me) ?? 0) + v);
      const mine = net.get(r.me);
      if (mine !== undefined && mine === net.get(r.other)) near.set(r.me, (near.get(r.me) ?? 0) + v);
    }
    return new Map([...total].map(([a, t]) => [a, t > 0 ? (near.get(a) ?? 0) / t : 0]));
  }

  /** What an account has done, for the sponsor's allowance and the API's limits (the SDK's `Standing`). */
  async standing(account: string, nowMs = Date.now()): Promise<Standing> {
    const [r] = await this.sql<{ label: number | null; sponsored: boolean | null; since: Date | null; volume: string | null; closed: number }[]>`
      SELECT
        (SELECT label FROM ${this.t("accounts")} WHERE account = ${account}) AS label,
        (SELECT sponsored FROM ${this.t("accounts")} WHERE account = ${account}) AS sponsored,
        (SELECT coalesce(opened_at, first_seen) FROM ${this.t("accounts")} WHERE account = ${account}) AS since,
        (SELECT coalesce(sum(abs(usdc)), 0) FROM ${this.t("outcome_flows")} WHERE account = ${account} AND kind IN ('take', 'fill')) +
        (SELECT coalesce(sum(margin), 0) FROM ${this.t("perp_positions")} WHERE owner = ${account} AND margin IS NOT NULL) +
        (SELECT coalesce(sum(usdc), 0) FROM ${this.t("coin_trades")} WHERE trader = ${account}) AS volume,
        ((SELECT count(*) FROM ${this.t("perp_positions")} WHERE owner = ${account} AND status IN ('closed', 'settled', 'liquidated')) +
         (SELECT count(DISTINCT f.series) FROM ${this.t("outcome_flows")} f JOIN ${this.t("series")} s ON s.id = f.series WHERE f.account = ${account} AND s.outcome <> 'open'))::int AS closed`;
    const days = (await this.activeDays([account])).get(account) ?? 0;
    const since = r?.since ? r.since.getTime() : null;
    return {
      activeDays: days,
      volumeUsdc: usdc(r?.volume ?? null),
      closedTrades: r?.closed ?? 0,
      ageDays: since === null ? 0 : Math.max(0, Math.floor((nowMs - since) / 86_400_000)),
      label: ((r?.label ?? 0) as AccountLabel),
      selfOpened: r?.sponsored === false,
    };
  }

  /**
   * The trading account a key acts for: the account its wallet owns, else the account holding it as
   * a live session (the most recently granted, should several). Null for a key the indexer has not
   * seen in either role yet (a session granted seconds ago, or a bare key).
   */
  async accountOfSigner(signer: string): Promise<string | null> {
    const rows = await this.sql<{ account: string }[]>`
      (SELECT account FROM ${this.t("accounts")} WHERE kind = 'wallet' AND wallet = ${signer} LIMIT 1)
      UNION ALL
      (SELECT account FROM ${this.t("sessions")} WHERE session = ${signer} AND revoked_at IS NULL AND expires_at > now() ORDER BY granted_at DESC LIMIT 1)`;
    return rows[0]?.account ?? null;
  }

  /** A person's open attention perps, for copy-trading: one per trend and side, sizes summed. */
  async openPerps(account: string): Promise<Array<{ identifier: string; side: "long" | "short"; qty: number; marginUsdc: number; entry: number | null }>> {
    const rows = await this.sql<{ identifier: string; is_long: boolean; qty: string; margin: string; entry: string | null }[]>`
      SELECT t.identifier, p.is_long, sum(p.qty) AS qty, sum(p.margin) AS margin, sum(p.qty * p.entry_index) / nullif(sum(p.qty), 0) AS entry
        FROM ${this.t("perp_positions")} p JOIN ${this.t("trends")} t ON t.number = p.trend
       WHERE p.owner = ${account} AND p.status IN ('open', 'pending_close') AND t.identifier IS NOT NULL
       GROUP BY t.identifier, p.is_long`;
    return rows.map((r) => ({ identifier: r.identifier, side: r.is_long ? "long" : "short", qty: num(r.qty) / 1e18, marginUsdc: usdc(r.margin), entry: points(r.entry) }));
  }

  /** Volume, trades, traders, holders, open interest and curation of a trend, counting people only. */
  async trend(identifier: string, nowSec: number, o: { withDemo?: boolean } = {}): Promise<TrendStats | null> {
    const [tr] = await this.sql<{ number: number }[]>`SELECT number FROM ${this.t("trends")} WHERE identifier = ${identifier} LIMIT 1`;
    if (!tr) return null;
    const n = tr.number;
    const since = nowSec - 86_400;
    const person = (column: string) => this.person(column);
    const [r] = await this.sql<{
      book: string | null;
      book24: string | null;
      coin: string | null;
      coin24: string | null;
      perp: string | null;
      perp24: string | null;
      n: number;
      traders: number;
      holders: number;
      long_oi: string | null;
      short_oi: string | null;
      open_perps: number;
      curation: string | null;
    }[]>`
      WITH s AS (SELECT id FROM ${this.t("series")} WHERE trend = ${n}),
           bt AS (SELECT * FROM ${this.t("book_trades")} b WHERE series IN (SELECT id FROM s) AND ${person("b.taker")}),
           ct AS (SELECT * FROM ${this.t("coin_trades")} c WHERE trend = ${n} AND ${person("c.trader")}),
           pp AS (SELECT * FROM ${this.t("perp_positions")} p WHERE trend = ${n} AND ${person("p.owner")})
      SELECT
        (SELECT sum(usdc) FROM bt) AS book,
        (SELECT sum(usdc) FROM bt WHERE at > to_timestamp(${since})) AS book24,
        (SELECT sum(usdc) FROM ct) AS coin,
        (SELECT sum(usdc) FROM ct WHERE at > to_timestamp(${since})) AS coin24,
        (SELECT sum(margin) FROM pp WHERE margin IS NOT NULL) AS perp,
        (SELECT sum(margin) FROM pp WHERE margin IS NOT NULL AND opened_at > to_timestamp(${since})) AS perp24,
        ((SELECT count(*) FROM bt) + (SELECT count(*) FROM ct) + (SELECT count(*) FROM pp WHERE opened_at IS NOT NULL))::int AS n,
        (SELECT count(DISTINCT a)::int FROM (
           SELECT taker AS a FROM bt UNION SELECT trader FROM ct UNION SELECT owner FROM pp WHERE opened_at IS NOT NULL) x) AS traders,
        (SELECT count(DISTINCT account)::int FROM (
           SELECT h.account FROM ${this.t("outcome_holdings")} h WHERE h.series IN (SELECT id FROM s) AND (h.up > 0 OR h.down > 0) AND ${person("h.account")}
           UNION SELECT cb.account FROM ${this.t("coin_balances")} cb WHERE cb.trend = ${n} AND cb.balance > 0 AND ${person("cb.account")}) y) AS holders,
        (SELECT sum(qty * entry_index / 1e18 / 1e6) FROM ${this.t("perp_positions")} WHERE trend = ${n} AND status IN ('open', 'pending_close') AND is_long) AS long_oi,
        (SELECT sum(qty * entry_index / 1e18 / 1e6) FROM ${this.t("perp_positions")} WHERE trend = ${n} AND status IN ('open', 'pending_close') AND NOT is_long) AS short_oi,
        (SELECT count(*)::int FROM ${this.t("perp_positions")} WHERE trend = ${n} AND status IN ('open', 'pending_close')) AS open_perps,
        (SELECT sum(amount) FROM ${this.t("curation")} WHERE trend = ${n}) AS curation`;
    const [d] = await this.sql<{ volume: string | null; volume24: string | null; n: number; traders: number }[]>`
      WITH s AS (SELECT id FROM ${this.t("series")} WHERE trend = ${n}),
           bt AS (SELECT * FROM ${this.t("book_trades")} b WHERE series IN (SELECT id FROM s) AND ${this.demoOnly("b.taker")}),
           ct AS (SELECT * FROM ${this.t("coin_trades")} c WHERE trend = ${n} AND ${this.demoOnly("c.trader")}),
           pp AS (SELECT * FROM ${this.t("perp_positions")} p WHERE trend = ${n} AND opened_at IS NOT NULL AND ${this.demoOnly("p.owner")})
      SELECT
        coalesce((SELECT sum(usdc) FROM bt), 0) + coalesce((SELECT sum(usdc) FROM ct), 0) + coalesce((SELECT sum(margin) FROM pp WHERE margin IS NOT NULL), 0) AS volume,
        coalesce((SELECT sum(usdc) FROM bt WHERE at > to_timestamp(${since})), 0) + coalesce((SELECT sum(usdc) FROM ct WHERE at > to_timestamp(${since})), 0)
          + coalesce((SELECT sum(margin) FROM pp WHERE margin IS NOT NULL AND opened_at > to_timestamp(${since})), 0) AS volume24,
        ((SELECT count(*) FROM bt) + (SELECT count(*) FROM ct) + (SELECT count(*) FROM pp))::int AS n,
        (SELECT count(DISTINCT a)::int FROM (SELECT taker AS a FROM bt UNION SELECT trader FROM ct UNION SELECT owner FROM pp) x) AS traders`;
    const demoStats = { volumeUsdc: usdc(d?.volume ?? null), volume24hUsdc: usdc(d?.volume24 ?? null), tradeCount: d?.n ?? 0, traderCount: d?.traders ?? 0 };
    // A trend no person traded or holds answers null (the app hides its strip), unless `withDemo` asks for the demo figures too.
    if (!r || (r.n === 0 && r.holders === 0 && r.open_perps === 0 && !(o.withDemo && demoStats.tradeCount > 0))) return null;
    const [curve] = await this.sql<{ stage: string; spot: string; reserve: string; graduated_at: Date | null }[]>`
      SELECT stage, spot, reserve, graduated_at FROM ${this.t("curves")} WHERE trend = ${n}`;
    return {
      volumeUsdc: usdc(r.book) + usdc(r.coin) + usdc(r.perp),
      volume24hUsdc: usdc(r.book24) + usdc(r.coin24) + usdc(r.perp24),
      tradeCount: r.n,
      traderCount: r.traders,
      holderCount: r.holders,
      // Open interest is the whole market's, the team's liquidity included: it is what traders face.
      perpLongOpenInterestUsdc: num(r.long_oi),
      perpShortOpenInterestUsdc: num(r.short_oi),
      perpOpenPositionCount: r.open_perps,
      curationEarnedUsdc: usdc(r.curation),
      // Spot is micro-USDC per whole coin times 1e18.
      coin: curve ? { stage: curve.stage, spotUsdc: num(curve.spot) / 1e18 / USDC, reserveUsdc: usdc(curve.reserve), graduatedAt: secs(curve.graduated_at) } : null,
      demo: demoStats,
    };
  }
}
