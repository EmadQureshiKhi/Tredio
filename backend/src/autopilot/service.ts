import { type BacktestResult, backtest, type Point } from "@tredio/autopilot";
import type { ChainReader, ChainTrend } from "../chain";
import type { Sql } from "../db";
import type { IndexHistory } from "../history";
import { baseOf } from "../identifiers";
import { indexCandles, MAX_LEVERAGE, type Rule, toEngineRule } from "./rules";

/**
 * Autopilot reads: the attention perps it can trade (one per live trend), the trend a rule follows,
 * and backtests built from the trend's attention history, which is both the signal and the price
 * the perp settles against, and its smart-money readings.
 */

export const MAX_BACKTEST_DAYS = 30;
/** Index candles for backtests: five minutes for up to about a month. */
const RESOLUTIONS = [300, 900, 3600] as const;
const MAX_CANDLES = 10_000;

export interface PerpMarket {
  /** The trend's identifier: the market a rule or copy names. */
  identifier: string;
  number: number;
  status: "active" | "cooling";
  /** The index now (points), which is the perp's mark. */
  index: number;
  updatedAt: number;
  maxLeverage: number;
}

export class AutopilotService {
  constructor(
    private readonly sql: Sql,
    private readonly chain: Pick<ChainReader, "trends">,
    private readonly history: Pick<IndexHistory, "points">,
    private readonly opts: { feeBps: number; slippageBps: number },
  ) {}

  /** The attention perps Autopilot can open: every active trend's. A cooling trend's perp takes no new risk. */
  async markets(): Promise<PerpMarket[]> {
    return (await this.chain.trends())
      .filter((t) => t.status === "Active" || t.status === "Cooling")
      .map((t) => ({ identifier: t.identifier, number: t.number, status: t.status === "Active" ? "active" : "cooling", index: t.index, updatedAt: t.updatedAt, maxLeverage: MAX_LEVERAGE }) as PerpMarket);
  }

  /** The trend a rule follows: the newest listing of its base identifier, live ones first. */
  async trendFor(identifier: string): Promise<ChainTrend | null> {
    const base = baseOf(identifier.toLowerCase());
    const matches = (await this.chain.trends()).filter((t) => baseOf(t.identifier) === base);
    const live = matches.filter((t) => t.status !== "Retired");
    return (live.length > 0 ? live : matches).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
  }

  async attention(trendId: string, sinceSec: number, untilSec?: number): Promise<Point[]> {
    return this.history.points(trendId, sinceSec, untilSec);
  }

  /** Nansen readings since `sinceSec`, taken no later than `takenBySec` (the trend's last report, as every public route cuts them). */
  async netflow(identifier: string, sinceSec: number, takenBySec: number): Promise<Point[]> {
    const rows = await this.sql<{ value: number; observed_at: Date }[]>`
      SELECT value, observed_at FROM measurements
       WHERE identifier = ${baseOf(identifier)} AND source = 'nansen' AND observed_at >= to_timestamp(${sinceSec})
         AND created_at <= to_timestamp(${takenBySec})
       ORDER BY observed_at`;
    return rows.map((r) => ({ t: Math.floor(r.observed_at.getTime() / 1000), v: r.value }));
  }

  /** Replays `rule` over the last `days` days of its trend's index. */
  async backtest(rule: Rule, days: number, nowSec = Math.floor(Date.now() / 1000)): Promise<BacktestResult & { trendId: string | null; resolutionSec: number }> {
    const from = nowSec - Math.min(days, MAX_BACKTEST_DAYS) * 86_400;
    const trend = await this.trendFor(rule.trend);
    if (!trend) throw new Error(`no trend ${rule.trend} is listed yet`);
    // Index history from before the window lets the first candles see a full lookback.
    const lookback = rule.entry.windowMin * 60;
    const [attention, netflow] = await Promise.all([this.attention(trend.id, from - lookback, nowSec), this.netflow(rule.trend, from - 86_400, trend.updatedAt)]);
    const resolutionSec = RESOLUTIONS.find((r) => (nowSec - from) / r <= MAX_CANDLES) ?? 3600;
    const candles = indexCandles(attention, from, nowSec, resolutionSec);
    const result = backtest({ rule: toEngineRule(rule), candles, resolutionSec, attention, netflow, feeBps: this.opts.feeBps, slippageBps: this.opts.slippageBps });
    return { ...result, trendId: trend.id, resolutionSec };
  }
}
