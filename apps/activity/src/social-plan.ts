// What a persona does next beside trading, and the Autopilot rules and copy settings it uses: pure,
// so it is tested without the API.
import type { TrendInfo } from "./content";
import { type Rng, type Style, weighted } from "./plan";

export type SocialKind = "call" | "post" | "reply";

/** The API's limit on calls an identity makes a day (backend/src/social/routes.ts `MAX_CALLS_PER_DAY`). */
export const API_CALLS_PER_DAY = 20;
/** Days in a call's window: most calls are for a day, some for a week. */
export const HORIZONS = [86_400, 604_800] as const;

/** Trends a persona may talk about: live, and not about to leave the board. */
export const talkable = (trends: readonly TrendInfo[]) => trends.filter((t) => t.status === "active" && !t.rotatingOut);

/**
 * The next social action: a call while it is under its day's share (1.5 times its rate, at most the
 * API's limit; one call per trend a day), a reply when another persona has a call it has not answered, else a post.
 */
export function nextSocialKind(o: { callsPerDay: number; postsPerDay: number; callsToday: number; canCall: boolean; canReply: boolean }, rng: Rng): SocialKind | null {
  const callCap = Math.min(API_CALLS_PER_DAY, Math.ceil(o.callsPerDay * 1.5));
  return weighted<SocialKind>(
    [
      ["call", o.canCall && o.callsToday < callCap ? o.callsPerDay : 0],
      ["reply", o.canReply ? o.postsPerDay * 0.4 : 0],
      ["post", o.postsPerDay * (o.canReply ? 0.6 : 1)],
    ],
    rng,
  );
}

/** A trend to call: live, not called by this persona today, hotter ones more often. */
export function callTrend(trends: readonly TrendInfo[], calledToday: ReadonlySet<string>, rng: Rng): TrendInfo | null {
  return weighted(talkable(trends).filter((t) => !calledToday.has(t.identifier)).map((t) => [t, 10 + t.index] as const), rng);
}

export const callHorizon = (rng: Rng): (typeof HORIZONS)[number] => (rng() < 0.85 ? HORIZONS[0] : HORIZONS[1]);

/** An Autopilot rule as the API takes it (backend/src/autopilot/rules.ts `ruleSchema`). */
export interface RuleInput {
  name: string;
  trend: string;
  entry: { attentionChangePct: number; windowMin: number; minIndex: number; smartMoney: "any"; side: "long" | "short" };
  size: { marginUsdc: number; leverage: number };
  exits: { stopLossPct: number; takeProfitPct: number; maxHoldMin: number };
  limits: { maxPositionUsdc: number; maxDailyLossUsdc: number; cooldownMin: number };
}

const between = (rng: Rng, lo: number, hi: number) => lo + rng() * (hi - lo);
/** `x` to the nearest `step`, without float noise (0.1 steps print as 1.9, not 1.9000000000000001). */
const round = (x: number, step: number) => Number((Math.round(x / step) * step).toFixed(6));

/**
 * A rule a persona would write for a trend: it trades the trend's attention perp on a move of a few
 * tenths of a percent over one to twelve hours (indexes step a few points a day as their sources
 * report, so a larger trigger seldom fires: on 2026-12-08 even 0.3% in two hours fired about once a
 * week per trend), with the persona's style choosing whether it follows the move or fades it, a stop
 * well inside liquidation and a time limit, so its trades close within the day.
 */
export function ruleFor(t: TrendInfo, style: Style, rng: Rng): RuleInput {
  const rising = rng() < 0.5;
  const fade = style === "contrarian" || (style === "swing" && rng() < 0.3);
  const side: "long" | "short" = rising !== fade ? "long" : "short";
  const pct = round(between(rng, 0.2, 0.8), 0.1);
  const windowMin = weighted([[60, 1], [180, 2], [360, 2], [720, 2]] as const, rng)!;
  const leverage = weighted([[1.5, 2], [2, 2], [3, 1]] as const, rng)!;
  const marginUsdc = round(between(rng, 3, 8), 0.5);
  const stopLossPct = round(between(rng, 6, Math.min(20, 90 / leverage)), 1);
  const takeProfitPct = round(between(rng, 4, 12), 1);
  const move = `${rising ? "+" : "-"}${pct}%`;
  return {
    name: `${t.displayName}: ${side} on ${move} in ${windowMin / 60}h`.slice(0, 60),
    trend: t.identifier,
    entry: { attentionChangePct: rising ? pct : -pct, windowMin, minIndex: 0, smartMoney: "any", side },
    size: { marginUsdc, leverage },
    exits: { stopLossPct, takeProfitPct, maxHoldMin: weighted([[240, 2], [480, 2], [720, 1]] as const, rng)! },
    limits: { maxPositionUsdc: Math.ceil(marginUsdc * leverage), maxDailyLossUsdc: marginUsdc * 3, cooldownMin: weighted([[30, 1], [60, 2], [120, 1]] as const, rng)! },
  };
}

/** Copy settings: a fixed margin per copied opening, at most three openings' worth on a trend, at most 2x, a daily loss stop. */
export function copySettings(marginUsdc: number) {
  return { mode: "fixed" as const, ratio: 1, fixedMarginUsdc: marginUsdc, maxMarginUsdc: marginUsdc * 3, maxLeverage: 2, maxDailyLossUsdc: marginUsdc * 4 };
}

/** Early access is bought again a day before it ends. */
export const RENEW_ACCESS_BEFORE_SEC = 86_400;
/** The Autopilot grant is renewed when less than this is left. */
export const RENEW_GRANT_BEFORE_SEC = 3 * 86_400;
export const GRANT_DAYS = 30;
/** A follow paused by its loss cap, or a rule paused by Autopilot, is resumed at most this often. */
export const RESUME_EVERY_SEC = 12 * 3600;
