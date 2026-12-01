import type { Candle, Point, Rule as EngineRule } from "@tredio/autopilot";
import { z } from "zod";
import { isSolanaAddress } from "../api/solana-auth";

/**
 * Autopilot rules on Tredio's own attention perps. A rule watches a trend's attention index and,
 * when it moves enough (and, optionally, smart money agrees), opens a perp on that same trend's
 * index, then exits on a stop, a take-profit or a time limit, inside position, daily-loss and
 * cooldown limits. The decision engine and backtester come from `@tredio/autopilot`, which calls
 * the traded instrument its "market": here that is the trend, and its price is the index.
 */

/** The perps program's leverage cap (MAX_LEVERAGE_BPS 30,000: 3x). */
export const MAX_LEVERAGE = 3;

/**
 * The session actions Autopilot asks an account to grant its executor (the program's action
 * bits): perp orders for rules and copies, and placing, cancelling and redeeming on the book for
 * copies of Up and Down positions. A grant with any other bit is refused.
 */
export const ACTION_BITS = { mintSets: 0, redeem: 1, placeOrder: 2, cancelOrder: 3, perpOrder: 4, seatTransfer: 5, coinTrade: 6, claim: 7 } as const;
export const AUTOPILOT_ACTIONS = (1 << ACTION_BITS.perpOrder) | (1 << ACTION_BITS.placeOrder) | (1 << ACTION_BITS.cancelOrder) | (1 << ACTION_BITS.redeem);
export const actionNames = (allowed: number) => Object.entries(ACTION_BITS).filter(([, bit]) => (allowed & (1 << bit)) !== 0).map(([name]) => name);

const identifier = z.string().regex(/^[a-z0-9:._-]{1,64}$/, "a trend identifier, for example topic:openai");

export const ruleSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    /** The trend whose attention index drives the rule and whose attention perp it trades, for example crypto:sol. */
    trend: identifier,
    entry: z.object({
      /** Attention change in percent over the window: 30 means up at least 30%, -20 down at least 20%. */
      attentionChangePct: z.number().min(-90).max(1000).refine((v) => v !== 0, "a change of 0% would always fire"),
      windowMin: z.number().int().min(5).max(7 * 24 * 60),
      /** Only act while the index is at or above this many points. */
      minIndex: z.number().min(0).max(100).default(0),
      /** Nansen smart-money net flow over 24 hours must agree (crypto trends): buying is a net inflow, selling an outflow. */
      smartMoney: z.enum(["any", "buying", "selling"]).default("any"),
      side: z.enum(["long", "short"]),
    }),
    size: z.object({
      /** USDC posted as margin per trade. */
      marginUsdc: z.number().positive().max(1_000_000),
      leverage: z.number().min(1).max(MAX_LEVERAGE),
    }),
    exits: z.object({
      /** Percent the index moves against the position. */
      stopLossPct: z.number().positive().max(90),
      takeProfitPct: z.number().positive().max(1000),
      /** Close after this long whatever the index did; 0 for no limit. */
      maxHoldMin: z.number().int().min(0).max(30 * 24 * 60).default(0),
    }),
    limits: z.object({
      /** Largest position notional (margin times leverage) in USDC. */
      maxPositionUsdc: z.number().positive(),
      /** Stop opening positions for the rest of the UTC day once realized losses reach this. */
      maxDailyLossUsdc: z.number().positive(),
      /** Wait this long after a position closes before opening the next. */
      cooldownMin: z.number().int().min(0).max(7 * 24 * 60).default(30),
    }),
  })
  .superRefine((r, ctx) => {
    const liquidation = 100 / r.size.leverage;
    if (r.exits.stopLossPct >= liquidation) {
      ctx.addIssue({
        code: "custom",
        path: ["exits", "stopLossPct"],
        message: `a ${r.exits.stopLossPct}% stop at ${r.size.leverage}x is beyond liquidation (about ${liquidation.toFixed(1)}%); lower the stop or the leverage`,
      });
    }
    if (r.size.marginUsdc * r.size.leverage > r.limits.maxPositionUsdc) {
      ctx.addIssue({ code: "custom", path: ["limits", "maxPositionUsdc"], message: "margin times leverage is above the maximum position" });
    }
  });

export type Rule = z.infer<typeof ruleSchema>;

/** The rule as the shared engine reads it: the traded "market" is the trend itself. */
export const toEngineRule = (r: Rule): EngineRule => ({ ...r, market: r.trend }) as EngineRule;

/**
 * Candles of a trend's attention index, `resolutionSec` wide, from its observations (oldest first):
 * open, high, low and close of the points in each bucket, an empty bucket carrying the last close.
 */
export function indexCandles(points: readonly Point[], fromSec: number, toSec: number, resolutionSec: number): Candle[] {
  const out: Candle[] = [];
  let i = 0;
  let last: number | null = null;
  while (i < points.length && points[i]!.t < fromSec) last = points[i++]!.v;
  for (let t = Math.floor(fromSec / resolutionSec) * resolutionSec; t < toSec; t += resolutionSec) {
    const inBucket: number[] = [];
    while (i < points.length && points[i]!.t < t + resolutionSec) inBucket.push(points[i++]!.v);
    if (inBucket.length > 0) {
      const o = last ?? inBucket[0]!;
      const c = inBucket.at(-1)!;
      out.push({ t, o, h: Math.max(o, ...inBucket), l: Math.min(o, ...inBucket), c });
      last = c;
    } else if (last !== null) out.push({ t, o: last, h: last, l: last, c: last });
  }
  return out;
}

/** A follow's leader: a trading account (base58 address) or a signals channel (`signals:<identity address>`). */
export const SIGNALS_PREFIX = "signals:";
export const signalLeader = (identity: string) => `${SIGNALS_PREFIX}${identity}`;
export const identityOfLeader = (leader: string): string | null => {
  if (!leader.startsWith(SIGNALS_PREFIX)) return null;
  const id = leader.slice(SIGNALS_PREFIX.length);
  return isSolanaAddress(id) ? id : null;
};
export const isLeader = (leader: string) => isSolanaAddress(leader) || identityOfLeader(leader) !== null;

/** A paid signal as the leader writes it: a trade on one trend's attention perp. */
export const signalInputSchema = z
  .object({
    kind: z.enum(["open", "close"]),
    /** The trend whose attention perp the signal trades. */
    market: identifier,
    side: z.enum(["long", "short"]),
    /** Openings: margin the leader commits to the trade, USDC; copies scale it by their own settings. */
    marginUsdc: z.number().positive().max(100_000).optional(),
    /** Openings: leverage, at most the perps program's cap. */
    leverage: z.number().min(1).max(MAX_LEVERAGE).optional(),
    note: z.string().max(280).default(""),
  })
  .refine((s) => s.kind === "close" || (s.marginUsdc !== undefined && s.leverage !== undefined), { message: "an opening names its margin and leverage", path: ["marginUsdc"] });
