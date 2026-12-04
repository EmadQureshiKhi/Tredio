import { LUNARCRUSH_API, LunarcrushNoReading, lunarcrushSeriesUrl, lunarcrushTopic, parseLunarcrushSeries } from "@tredio/sdk";
import { type Fetch, HttpError } from "./http";
import { CallPacer } from "./pacer";

export { LunarcrushNoReading } from "@tredio/sdk";

/**
 * LunarCrush (https://lunarcrush.com/api4): distinct creators posting about a topic on X, YouTube,
 * TikTok, Reddit, Instagram and news, hour by hour. The request and the reading of its answer are
 * the SDK's (readings.ts), so every oracle signer sends the same request for a reading's window.
 *
 * One account, one allowance: LunarCrush counts every call of an account's keys against its daily
 * allowance (its terms forbid spreading calls over accounts or keys to get around it), and each
 * answer says how many calls the account has left today (`x-rate-limit-day-remaining`) and when the
 * day resets. The client keeps `reserve` calls for the signers and the radar: at or below it, it
 * stops asking until the reset. Calls go out one at a time, a jittered 1.5 to 3 seconds apart; a
 * caller waits its turn (a tick's eight readings take about 20 seconds).
 *
 * - 429: the client rests for its Retry-After or a backoff doubling from 2 seconds to 2 minutes
 *   (LunarCrush asks for exponential backoff; refused calls are not counted).
 * - 5xx: rests 45 seconds (LunarCrush suggests 30 to 60).
 * - 401 or 403: the key was refused; the client rests an hour and says so on the system view.
 * - 402: this topic needs a paid plan. The topic sits out a day (no reading, never a zero), and the
 *   trend keeps its other sources.
 * - A topic LunarCrush answers under another name, or without any hourly buckets, is no reading
 *   either (LunarcrushNoReading); it is asked again after `noDataRetryMs`.
 */

export const LUNARCRUSH_MIN_GAP_MS = 1_500;
export const LUNARCRUSH_MAX_GAP_MS = 3_000;
export const LUNARCRUSH_FIRST_BACKOFF_MS = 2_000;
export const LUNARCRUSH_MAX_BACKOFF_MS = 120_000;
export const LUNARCRUSH_SERVER_REST_MS = 45_000;
export const LUNARCRUSH_KEY_REST_MS = 3_600_000;
export const LUNARCRUSH_LOCKED_MS = 86_400_000;
export const LUNARCRUSH_NO_DATA_RETRY_MS = 6 * 3_600_000;
export const LUNARCRUSH_TIMEOUT_MS = 20_000;
/** Calls kept back each day for the oracle signers' own counts and the radar. */
export const LUNARCRUSH_DEFAULT_RESERVE = 150;

/** A trending topic, as topics/list/v1 answers. */
export interface LunarTopic {
  topic: string;
  title: string;
  rank: number;
  rankHourAgo: number | null;
  rankDayAgo: number | null;
  contributors: number;
  posts: number;
  interactions: number;
}

/** The topic needs a paid LunarCrush plan. */
export class LunarcrushLocked extends Error {
  constructor(readonly topic: string) {
    super(`lunarcrush: "${topic}" needs a paid plan`);
  }
}

/** LunarCrush may not be asked now: resting after a refusal, the key refused, or the day's calls down to the reserve. */
export class LunarcrushResting extends Error {
  constructor(
    readonly reason: string,
    readonly untilMs: number,
  ) {
    super(`lunarcrush: ${reason}`);
  }
}

export interface LunarcrushOptions {
  base?: string;
  reserve?: number;
  noDataRetryMs?: number;
  now?: () => number;
  pacer?: CallPacer;
}

export interface LunarcrushStatus {
  configured: true;
  /** Calls the account has left today, from LunarCrush's last answer (null before the first). */
  remaining: number | null;
  /** The account's calls for today, as LunarCrush's last answer gave them. */
  dayLimit: number | null;
  /** When LunarCrush's day resets (ms), from its last answer. */
  resetAt: number | null;
  reserve: number;
  calls: { ok: number; refused: number; failed: number };
  /** Why the client is not asking now, and until when (ms), or null. */
  resting: { reason: string; until: number } | null;
  lastError: string | null;
  lastStatus: number | null;
  lastOkAt: number | null;
  /** Topics that need a paid plan, sitting out until the given time (ms). */
  locked: Array<{ topic: string; until: number }>;
  /** Topics LunarCrush answered with no reading, asked again after the given time (ms). */
  noData: Array<{ topic: string; until: number; reason: string }>;
}

export class Lunarcrush {
  private readonly base: string;
  private readonly reserve: number;
  private readonly now: () => number;
  private readonly pacer: CallPacer;
  private restUntil = 0;
  private restReason = "";
  private backoffMs = LUNARCRUSH_FIRST_BACKOFF_MS;
  private remaining: number | null = null;
  private dayLimit: number | null = null;
  private resetAt: number | null = null;
  private lastError: string | null = null;
  private lastStatus: number | null = null;
  private lastOkAt: number | null = null;
  private readonly calls = { ok: 0, refused: 0, failed: 0 };
  private readonly locked = new Map<string, number>();
  private readonly noData = new Map<string, { until: number; reason: string }>();

  constructor(
    private readonly key: string,
    private readonly fetchImpl: Fetch,
    private readonly o: LunarcrushOptions = {},
  ) {
    if (!key.trim()) throw new Error("lunarcrush: an API key is required");
    this.base = (o.base ?? LUNARCRUSH_API).replace(/\/$/, "");
    this.reserve = o.reserve ?? LUNARCRUSH_DEFAULT_RESERVE;
    this.now = o.now ?? Date.now;
    this.pacer = o.pacer ?? new CallPacer("lunarcrush", { minGapMs: LUNARCRUSH_MIN_GAP_MS, maxGapMs: LUNARCRUSH_MAX_GAP_MS, keyGapMs: 0, keyJitter: 0 }, this.now);
  }

  /** Whether a call may go now (not resting, the day's calls above the reserve). */
  get available(): boolean {
    return this.restingUntil() <= this.now();
  }

  /** Milliseconds until the next call could start, 0 when one may now (the pacer's gap included). */
  nextCallInMs(): number {
    return Math.max(0, this.restingUntil() - this.now(), this.pacer.waitMs());
  }

  /** Whether `topic` sits out now: it needs a paid plan, or LunarCrush answered it with no reading lately. */
  skips(topic: string): boolean {
    const t = this.now();
    return (this.locked.get(topic) ?? 0) > t || (this.noData.get(topic)?.until ?? 0) > t;
  }

  /** Distinct creators posting about `topic` in the hourly buckets that start in [fromSec, toSec). */
  async creators(topic: string, fromSec: number, toSec: number): Promise<number> {
    const body = await this.call(lunarcrushSeriesUrl(topic, fromSec, toSec, this.base), topic);
    try {
      const n = parseLunarcrushSeries(body, topic, fromSec, toSec);
      this.noData.delete(topic);
      return n;
    } catch (e) {
      if (e instanceof LunarcrushNoReading) this.noData.set(topic, { until: this.now() + (this.o.noDataRetryMs ?? LUNARCRUSH_NO_DATA_RETRY_MS), reason: e.reason });
      throw e;
    }
  }

  /** The trending topics, most attention first. */
  async trending(limit = 50): Promise<LunarTopic[]> {
    const body = (await this.call(`${this.base}/topics/list/v1`, null)) as { data?: unknown };
    if (!Array.isArray(body?.data)) throw new Error("lunarcrush: malformed topics list");
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const out: LunarTopic[] = [];
    for (const raw of body.data as Array<Record<string, unknown>>) {
      const topic = typeof raw?.topic === "string" ? lunarcrushTopic(raw.topic) : null;
      const title = typeof raw?.title === "string" ? raw.title.trim().slice(0, 120) : "";
      const rank = num(raw?.topic_rank);
      if (!topic || topic !== raw.topic || !title || rank === null) continue;
      out.push({
        topic,
        title,
        rank,
        rankHourAgo: num(raw.topic_rank_1h_previous),
        rankDayAgo: num(raw.topic_rank_24h_previous),
        contributors: num(raw.num_contributors) ?? 0,
        posts: num(raw.num_posts) ?? 0,
        interactions: num(raw.interactions_24h) ?? 0,
      });
    }
    return out.sort((a, b) => a.rank - b.rank).slice(0, limit);
  }

  status(): LunarcrushStatus {
    const t = this.now();
    const until = this.restingUntil();
    return {
      configured: true,
      remaining: this.remaining,
      dayLimit: this.dayLimit,
      resetAt: this.resetAt,
      reserve: this.reserve,
      calls: { ...this.calls },
      resting: until > t ? { reason: this.restingReason(), until } : null,
      lastError: this.lastError,
      lastStatus: this.lastStatus,
      lastOkAt: this.lastOkAt,
      locked: [...this.locked].filter(([, u]) => u > t).map(([topic, u]) => ({ topic, until: u })),
      noData: [...this.noData].filter(([, v]) => v.until > t).map(([topic, v]) => ({ topic, until: v.until, reason: v.reason })),
    };
  }

  private spent(): boolean {
    return this.remaining !== null && this.remaining <= this.reserve && (this.resetAt ?? 0) > this.now();
  }

  private restingUntil(): number {
    return Math.max(this.restUntil, this.spent() ? this.resetAt! : 0);
  }

  private restingReason(): string {
    return this.restUntil > this.now() ? this.restReason : `the day's calls are down to the reserve of ${this.reserve} kept for the signers and the radar`;
  }

  private rest(ms: number, reason: string) {
    this.restUntil = Math.max(this.restUntil, this.now() + ms);
    this.restReason = reason;
  }

  private async call(url: string, topic: string | null): Promise<unknown> {
    if (topic && (this.locked.get(topic) ?? 0) > this.now()) throw new LunarcrushLocked(topic);
    if (!this.available) throw new LunarcrushResting(this.restingReason(), this.restingUntil());
    return this.pacer.run(async () => {
      if (!this.available) throw new LunarcrushResting(this.restingReason(), this.restingUntil());
      let res: Response;
      let body: string;
      try {
        res = await this.fetchImpl(url, { headers: { accept: "application/json", authorization: `Bearer ${this.key}` }, signal: AbortSignal.timeout(LUNARCRUSH_TIMEOUT_MS) });
        body = await res.text();
      } catch (e) {
        this.calls.failed++;
        this.lastError = (e as Error).message.slice(0, 200);
        this.lastStatus = null;
        this.rest(LUNARCRUSH_SERVER_REST_MS, "no answer from LunarCrush");
        throw e;
      }
      this.readAllowance(res.headers);
      this.lastStatus = res.status;
      if (res.status === 429) {
        this.calls.refused++;
        const after = Number(res.headers.get("retry-after"));
        this.rest(Math.max(this.backoffMs, Number.isFinite(after) && after > 0 ? after * 1000 : 0), "rate limited");
        this.backoffMs = Math.min(this.backoffMs * 2, LUNARCRUSH_MAX_BACKOFF_MS);
        this.lastError = "rate limited (429)";
        throw new HttpError("lunarcrush", 429, body);
      }
      if (res.status === 401 || res.status === 403) {
        this.calls.refused++;
        this.rest(LUNARCRUSH_KEY_REST_MS, `the key was refused (HTTP ${res.status})`);
        this.lastError = `the key was refused (HTTP ${res.status}): ${body.slice(0, 120)}`;
        throw new HttpError("lunarcrush", res.status, body);
      }
      if (res.status === 402 && topic) {
        this.calls.refused++;
        this.locked.set(topic, this.now() + LUNARCRUSH_LOCKED_MS);
        this.lastError = `"${topic}" needs a paid plan`;
        throw new LunarcrushLocked(topic);
      }
      if (res.status >= 500) {
        this.calls.failed++;
        this.rest(LUNARCRUSH_SERVER_REST_MS, `LunarCrush answered ${res.status}`);
        this.lastError = `HTTP ${res.status}`;
        throw new HttpError("lunarcrush", res.status, body);
      }
      if (!res.ok) {
        this.calls.failed++;
        this.lastError = `HTTP ${res.status}: ${body.slice(0, 120)}`;
        throw new HttpError("lunarcrush", res.status, body);
      }
      this.calls.ok++;
      this.backoffMs = LUNARCRUSH_FIRST_BACKOFF_MS;
      this.lastOkAt = this.now();
      try {
        return JSON.parse(body) as unknown;
      } catch {
        throw new Error(`lunarcrush: response is not JSON: ${body.slice(0, 120)}`);
      }
    }, true);
  }

  private readAllowance(h: Headers) {
    const n = (name: string) => {
      const v = h.get(name);
      const x = v === null ? Number.NaN : Number(v);
      return Number.isFinite(x) ? x : null;
    };
    const remaining = n("x-rate-limit-day-remaining");
    const limit = n("x-rate-limit-day");
    const reset = n("x-rate-limit-day-reset");
    if (remaining !== null) this.remaining = remaining;
    if (limit !== null) this.dayLimit = limit;
    if (reset !== null) this.resetAt = reset * 1000;
  }
}
