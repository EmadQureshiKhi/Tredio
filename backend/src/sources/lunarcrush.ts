import { LUNARCRUSH_API, LunarcrushNoReading, lunarcrushSeriesUrl, lunarcrushTopic, parseLunarcrushSeries } from "@tredio/sdk";
import { type Fetch, HttpError } from "./http";
import { CallPacer } from "./pacer";

export { LunarcrushNoReading } from "@tredio/sdk";

/**
 * LunarCrush (https://lunarcrush.com/api4): distinct creators posting about a topic on X, YouTube,
 * TikTok, Reddit, Instagram and news, hour by hour. The request and the reading of its answer are
 * the SDK's (readings.ts), so every oracle signer sends the same request for a reading's window.
 *
 * Keys: each key's account has its own allowance of calls, and each answer says how many that key
 * has left (`x-rate-limit-day-remaining`; on a free account they do not refill) and when its day
 * resets. Every call goes through the usable key with the most calls left, so the keys drain
 * evenly. The client keeps `reserve` calls, over all its keys together, for the signers' own
 * counts and the radar: at or below it, it stops asking until the earliest reset. Calls go out one
 * at a time, a jittered 1.5 to 3 seconds apart; a caller waits its turn (a tick's eight readings take
 * about 20 seconds). (Several accounts' keys are used with LunarCrush's permission for the hackathon.)
 *
 * - 429: that key rests for its Retry-After or a backoff doubling from 2 seconds to 2 minutes
 *   (LunarCrush asks for exponential backoff; refused calls are not counted), and the next key goes.
 * - 5xx or no answer: the client rests 45 seconds (LunarCrush suggests 30 to 60).
 * - 401 or 403: that key was refused and rests an hour.
 * - 402 ("needs an Individual or higher subscription"): either the key's plan does not cover the
 *   endpoint, or the topic needs a paid plan. The call tries the other keys: when one answers, the
 *   refusing key sits out a day; when every key refuses, the topic sits out a day (no reading, never
 *   a zero), and the trend keeps its other sources.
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
/** Calls kept back, over every key, for the oracle signers' own counts and the radar. */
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

/** The topic needs a paid LunarCrush plan: every key was refused it. */
export class LunarcrushLocked extends Error {
  constructor(readonly topic: string) {
    super(`lunarcrush: "${topic}" needs a paid plan`);
  }
}

/** LunarCrush may not be asked now: every key resting or refused, the service failing, or the calls down to the reserve. */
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

/** One key as the system view shows it: its last four characters, never the key. */
export interface LunarcrushKeyStatus {
  key: string;
  remaining: number | null;
  resetAt: number | null;
  /** Why this key is not used now, and until when (ms), or null. */
  out: { reason: string; until: number } | null;
  ok: number;
  lastError: string | null;
}

export interface LunarcrushStatus {
  configured: true;
  /** Calls left over every usable key, from LunarCrush's last answers (null before any). */
  remaining: number | null;
  /** The keys' allowances as their last answers gave them, together. */
  dayLimit: number | null;
  /** The earliest time a key's day resets (ms). */
  resetAt: number | null;
  reserve: number;
  calls: { ok: number; refused: number; failed: number };
  /** Why the client is not asking now, and until when (ms), or null. */
  resting: { reason: string; until: number } | null;
  lastError: string | null;
  lastStatus: number | null;
  lastOkAt: number | null;
  keys: LunarcrushKeyStatus[];
  /** Topics that need a paid plan, sitting out until the given time (ms). */
  locked: Array<{ topic: string; until: number }>;
  /** Topics LunarCrush answered with no reading, asked again after the given time (ms). */
  noData: Array<{ topic: string; until: number; reason: string }>;
}

interface KeyState {
  key: string;
  remaining: number | null;
  dayLimit: number | null;
  resetAt: number | null;
  outUntil: number;
  outReason: string;
  backoffMs: number;
  ok: number;
  lastError: string | null;
}

const mask = (key: string) => `...${key.slice(-4)}`;

export class Lunarcrush {
  private readonly base: string;
  private readonly reserve: number;
  private readonly now: () => number;
  private readonly pacer: CallPacer;
  private readonly keys: KeyState[];
  private restUntil = 0;
  private restReason = "";
  private lastError: string | null = null;
  private lastStatus: number | null = null;
  private lastOkAt: number | null = null;
  private readonly calls = { ok: 0, refused: 0, failed: 0 };
  private readonly locked = new Map<string, number>();
  private readonly noData = new Map<string, { until: number; reason: string }>();

  constructor(
    keys: string | readonly string[],
    private readonly fetchImpl: Fetch,
    private readonly o: LunarcrushOptions = {},
  ) {
    const list = [...new Set((typeof keys === "string" ? [keys] : keys).map((k) => k.trim()).filter(Boolean))];
    if (list.length === 0) throw new Error("lunarcrush: an API key is required");
    this.keys = list.map((key) => ({ key, remaining: null, dayLimit: null, resetAt: null, outUntil: 0, outReason: "", backoffMs: LUNARCRUSH_FIRST_BACKOFF_MS, ok: 0, lastError: null }));
    this.base = (o.base ?? LUNARCRUSH_API).replace(/\/$/, "");
    this.reserve = o.reserve ?? LUNARCRUSH_DEFAULT_RESERVE;
    this.now = o.now ?? Date.now;
    this.pacer = o.pacer ?? new CallPacer("lunarcrush", { minGapMs: LUNARCRUSH_MIN_GAP_MS, maxGapMs: LUNARCRUSH_MAX_GAP_MS, keyGapMs: 0, keyJitter: 0 }, this.now);
  }

  /** Whether a call may go now (a usable key, not resting, the calls above the reserve). */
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
    const usable = this.usableKeys(t);
    const known = usable.filter((k) => k.remaining !== null);
    const sum = (f: (k: KeyState) => number | null) => (known.length > 0 ? known.reduce((a, k) => a + (f(k) ?? 0), 0) : null);
    const resets = this.keys.map((k) => k.resetAt).filter((r): r is number => r !== null && r > t);
    return {
      configured: true,
      remaining: sum((k) => k.remaining),
      dayLimit: sum((k) => k.dayLimit),
      resetAt: resets.length > 0 ? Math.min(...resets) : null,
      reserve: this.reserve,
      calls: { ...this.calls },
      resting: until > t ? { reason: this.restingReason(), until } : null,
      lastError: this.lastError,
      lastStatus: this.lastStatus,
      lastOkAt: this.lastOkAt,
      keys: this.keys.map((k) => ({ key: mask(k.key), remaining: k.remaining, resetAt: k.resetAt, out: k.outUntil > t ? { reason: k.outReason, until: k.outUntil } : null, ok: k.ok, lastError: k.lastError })),
      locked: [...this.locked].filter(([, u]) => u > t).map(([topic, u]) => ({ topic, until: u })),
      noData: [...this.noData].filter(([, v]) => v.until > t).map(([topic, v]) => ({ topic, until: v.until, reason: v.reason })),
    };
  }

  private usableKeys(t = this.now()): KeyState[] {
    return this.keys.filter((k) => k.outUntil <= t);
  }

  /** Down to the reserve: every usable key's calls are known and together at or under it. */
  private spentUntil(t = this.now()): number {
    const usable = this.usableKeys(t);
    if (usable.length === 0 || usable.some((k) => k.remaining === null)) return 0;
    if (usable.reduce((a, k) => a + k.remaining!, 0) > this.reserve) return 0;
    // Once a key's day has reset its count may have refilled: ask again.
    const resets = usable.map((k) => k.resetAt).filter((r): r is number => r !== null && r > t);
    return resets.length > 0 ? Math.min(...resets) : 0;
  }

  private restingUntil(): number {
    const t = this.now();
    const usable = this.usableKeys(t);
    const keysBack = usable.length > 0 ? 0 : Math.min(...this.keys.map((k) => k.outUntil));
    return Math.max(this.restUntil, this.spentUntil(t), keysBack);
  }

  private restingReason(): string {
    const t = this.now();
    if (this.restUntil > t) return this.restReason;
    if (this.usableKeys(t).length === 0) return `every key is out (${this.keys.map((k) => `${mask(k.key)}: ${k.outReason}`).join("; ")})`;
    return `the calls left are down to the reserve of ${this.reserve} kept for the signers and the radar`;
  }

  /** The usable key with the most calls left (an unread one first, to learn it), skipping `tried`. */
  private pick(tried: ReadonlySet<KeyState>): KeyState | null {
    const candidates = this.usableKeys().filter((k) => !tried.has(k));
    if (candidates.length === 0) return null;
    return candidates.reduce((best, k) => ((k.remaining ?? Number.POSITIVE_INFINITY) > (best.remaining ?? Number.POSITIVE_INFINITY) ? k : best));
  }

  private outKey(k: KeyState, ms: number, reason: string) {
    k.outUntil = Math.max(k.outUntil, this.now() + ms);
    k.outReason = reason;
    k.lastError = reason;
  }

  private async call(url: string, topic: string | null): Promise<unknown> {
    if (topic && (this.locked.get(topic) ?? 0) > this.now()) throw new LunarcrushLocked(topic);
    if (!this.available) throw new LunarcrushResting(this.restingReason(), this.restingUntil());
    const tried = new Set<KeyState>();
    const refusedPlan: KeyState[] = [];
    for (;;) {
      const k = this.pick(tried);
      if (!k) {
        // Every usable key refused this with 402: the topic (or the endpoint) needs a paid plan.
        if (refusedPlan.length > 0 && topic) {
          this.locked.set(topic, this.now() + LUNARCRUSH_LOCKED_MS);
          this.lastError = `"${topic}" needs a paid plan`;
          throw new LunarcrushLocked(topic);
        }
        throw new LunarcrushResting(this.restingReason(), this.restingUntil());
      }
      tried.add(k);
      const outcome = await this.pacer.run(() => this.send(url, k), true);
      if (outcome.kind === "ok") {
        // Another key answered what these refused: their plans, not the topic, are the limit.
        for (const r of refusedPlan) this.outKey(r, LUNARCRUSH_LOCKED_MS, "its plan does not cover this endpoint (402)");
        return outcome.body;
      }
      if (outcome.kind === "plan") refusedPlan.push(k);
      if (outcome.kind === "fatal") throw outcome.error;
      // A key that was rate limited, refused or out of plan: the next key takes the call.
    }
  }

  private async send(url: string, k: KeyState): Promise<{ kind: "ok"; body: unknown } | { kind: "plan" } | { kind: "next" } | { kind: "fatal"; error: Error }> {
    if (this.restUntil > this.now()) return { kind: "fatal", error: new LunarcrushResting(this.restReason, this.restUntil) };
    let res: Response;
    let body: string;
    try {
      res = await this.fetchImpl(url, { headers: { accept: "application/json", authorization: `Bearer ${k.key}` }, signal: AbortSignal.timeout(LUNARCRUSH_TIMEOUT_MS) });
      body = await res.text();
    } catch (e) {
      this.calls.failed++;
      this.lastError = (e as Error).message.slice(0, 200);
      this.lastStatus = null;
      this.restUntil = this.now() + LUNARCRUSH_SERVER_REST_MS;
      this.restReason = "no answer from LunarCrush";
      return { kind: "fatal", error: e as Error };
    }
    this.readAllowance(k, res.headers);
    this.lastStatus = res.status;
    if (res.status === 429) {
      this.calls.refused++;
      const after = Number(res.headers.get("retry-after"));
      this.outKey(k, Math.max(k.backoffMs, Number.isFinite(after) && after > 0 ? after * 1000 : 0), "rate limited (429)");
      k.backoffMs = Math.min(k.backoffMs * 2, LUNARCRUSH_MAX_BACKOFF_MS);
      this.lastError = "rate limited (429)";
      return { kind: "next" };
    }
    if (res.status === 401 || res.status === 403) {
      this.calls.refused++;
      this.outKey(k, LUNARCRUSH_KEY_REST_MS, `the key was refused (HTTP ${res.status})`);
      this.lastError = `${mask(k.key)} was refused (HTTP ${res.status}): ${body.slice(0, 120)}`;
      return { kind: "next" };
    }
    if (res.status === 402) {
      this.calls.refused++;
      return { kind: "plan" };
    }
    if (res.status >= 500) {
      this.calls.failed++;
      this.restUntil = this.now() + LUNARCRUSH_SERVER_REST_MS;
      this.restReason = `LunarCrush answered ${res.status}`;
      this.lastError = `HTTP ${res.status}`;
      return { kind: "fatal", error: new HttpError("lunarcrush", res.status, body) };
    }
    if (!res.ok) {
      this.calls.failed++;
      this.lastError = `HTTP ${res.status}: ${body.slice(0, 120)}`;
      return { kind: "fatal", error: new HttpError("lunarcrush", res.status, body) };
    }
    this.calls.ok++;
    k.ok++;
    k.backoffMs = LUNARCRUSH_FIRST_BACKOFF_MS;
    k.lastError = null;
    this.lastOkAt = this.now();
    try {
      return { kind: "ok", body: JSON.parse(body) as unknown };
    } catch {
      return { kind: "fatal", error: new Error(`lunarcrush: response is not JSON: ${body.slice(0, 120)}`) };
    }
  }

  private readAllowance(k: KeyState, h: Headers) {
    const n = (name: string) => {
      const v = h.get(name);
      const x = v === null ? Number.NaN : Number(v);
      return Number.isFinite(x) ? x : null;
    };
    const remaining = n("x-rate-limit-day-remaining");
    const limit = n("x-rate-limit-day");
    const reset = n("x-rate-limit-day-reset");
    if (remaining !== null) k.remaining = remaining;
    if (limit !== null) k.dayLimit = limit;
    if (reset !== null) k.resetAt = reset * 1000;
  }
}
