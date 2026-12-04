import { GdeltEmpty, gdeltQuery, gdeltTimelineUrl, MENTIONS_WINDOW_SEC, parseTimeline } from "@tredio/sdk";
import { type Fetch, HttpError } from "./http";

// The request and the reading of its answer are the SDK's, so the oracle's signers send the same
// request for a reading's window and read the answer the same way.
export { GDELT_STALE_SEC, GdeltEmpty, gdeltDate, gdeltQuery, parseTimeline } from "@tredio/sdk";

/**
 * GDELT DOC 2.0 (https://blog.gdeltproject.org/gdelt-doc-2-0-api-debuts/), keyless: how many news
 * articles worldwide matched a query over the last day.
 *
 * GDELT asks for at most one request every 5 seconds and refuses bursts, often with a 429 even
 * when a client keeps to that, so every request goes through one pacer: one at a time, each
 * starting a jittered 6 to 10 seconds after the previous answer ended (GDELT counts from there,
 * and an answer can take many seconds). A refusal (a 429, the plain-text plea GDELT sometimes
 * sends with a 200, or empty answers) rests the lane that got it for its Retry-After or a backoff
 * that doubles from 2 minutes to an hour, and the next request takes another lane. So does a lane
 * that failed: no answer (a network error or a timeout), a 403 or 407, or a 5xx. GDELT throttles
 * each address on its own, and shared proxy addresses often arrive already throttled, so only
 * refusals on half the lanes in a row (at least three) mean GDELT itself is shedding load; the whole
 * source then rests too, from 5 minutes doubling to an hour, until a reading comes back. A failure
 * does not count toward that, since it may be the lane's own route. A lane is a Fetch with an optional readiness check;
 * the default is a single direct one.
 */

export const GDELT_MIN_GAP_MS = 6_000;
export const GDELT_MAX_GAP_MS = 10_000;
export const GDELT_FIRST_REST_MS = 120_000;
export const GDELT_MAX_REST_MS = 3_600_000;
/** Refusals in a row, on any lanes, that rest the whole source: this many, or half the lanes when there are more. */
export const GDELT_SOURCE_STRIKES = 3;
export const gdeltSourceStrikes = (lanes: number) => Math.max(GDELT_SOURCE_STRIKES, Math.ceil(lanes / 2));
export const GDELT_FIRST_SOURCE_REST_MS = 300_000;
/** Empty answers in a row on one lane before they count as a refusal. */
export const GDELT_EMPTY_STRIKES = 2;
/** How long a request may take, answer included. */
export const GDELT_TIMEOUT_MS = 30_000;
const THROTTLED_TEXT = /^\s*please limit requests/i;

export interface GdeltLane {
  /** For logs and tests only. */
  id: string;
  fetch: Fetch;
  /** False while the lane may not be used (another client needs it, or its budget is spent). */
  ready?: () => boolean;
}

export interface GdeltOptions {
  /**
   * Ways to reach GDELT. The first takes every request while it is ready and not resting; the others
   * take turns while it rests.
   */
  lanes?: GdeltLane[];
  /** A number in [0, 1) for the jitter. */
  random?: () => number;
}

interface LaneState {
  lane: GdeltLane;
  restUntil: number;
  restMs: number;
  empties: number;
}

export class Gdelt {
  private queue: Promise<unknown> = Promise.resolve();
  private nextAt = 0;
  private turn = 0;
  private strikes = 0;
  private sourceRestUntil = 0;
  private sourceRestMs = GDELT_FIRST_SOURCE_REST_MS;
  private readonly lanes: LaneState[];
  private readonly random: () => number;
  /** Counters for the admin view and the logs: `refused` counts refusals, `failed` lanes that did not answer or failed. */
  readonly counts = { requests: 0, refused: 0, failed: 0, empty: 0, readings: 0 };

  constructor(
    fetchImpl: Fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly now: () => number = Date.now,
    opts: GdeltOptions = {},
  ) {
    const lanes = opts.lanes && opts.lanes.length > 0 ? opts.lanes : [{ id: "direct", fetch: fetchImpl }];
    this.lanes = lanes.map((lane) => ({ lane, restUntil: 0, restMs: GDELT_FIRST_REST_MS, empties: 0 }));
    this.random = opts.random ?? Math.random;
  }

  /**
   * Whether a request could go now: false while the source rests, or while no lane can send (each
   * one resting, or not ready: no fallback budget left, its route resting, or its Elfa key busy).
   */
  get available(): boolean {
    const t = this.now();
    return this.sourceRestUntil <= t && this.lanes.some((l) => this.usable(l, t));
  }

  /**
   * When a request may go again: now when one may. A lane that is only not ready has no known end,
   * so while one is, the answer is the source's own rest, or now.
   */
  get restingUntil(): number {
    const t = this.now();
    if (this.available) return t;
    const resting = this.lanes.filter((l) => l.restUntil > t);
    const lanesAt = resting.length === this.lanes.length ? Math.min(...resting.map((l) => l.restUntil)) : t;
    return Math.max(this.sourceRestUntil, lanesAt, t);
  }

  /**
   * News articles matching any keyword over the day that ends at `toSec` (now by default), asked
   * for that exact window so it can be asked again later. Null when GDELT answered without a
   * usable timeline (nothing matched, or its index showed no recent articles at all); throws when
   * every lane is resting or GDELT refused.
   */
  articles(keywords: readonly string[], toSec: number = Math.floor(this.now() / 1000)): Promise<number | null> {
    const q = gdeltQuery(keywords);
    if (q === null) return Promise.reject(new Error("gdelt: no keyword is long enough to search"));
    return this.serial(async () => {
      if (!this.available) throw new Error("gdelt: resting after rate limiting");
      const wait = this.nextAt - this.now();
      if (wait > 0) await this.sleep(wait);
      const state = this.pick();
      if (!state) throw new Error("gdelt: resting after rate limiting");
      this.counts.requests++;
      const url = gdeltTimelineUrl(q, toSec - MENTIONS_WINDOW_SEC, toSec);
      let res: Response;
      let body: string;
      try {
        res = await state.lane.fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(GDELT_TIMEOUT_MS) });
        body = await res.text();
      } catch (e) {
        // No answer in time, on this server's own path or through a route: the next request takes another lane.
        this.fail(state);
        throw e;
      } finally {
        this.nextAt = this.now() + this.gap();
      }
      // GDELT also throttles with a 200 and a plain-text plea instead of a 429.
      if (res.status === 429 || THROTTLED_TEXT.test(body)) {
        const after = Number(res.headers.get("retry-after"));
        this.refuse(state, Number.isFinite(after) && after > 0 ? after * 1000 : undefined);
        throw new HttpError("gdelt", 429, body);
      }
      if (!res.ok) {
        // Blocked (403), a route refusing its credentials (407) or a failure (5xx): another lane may do better.
        if (res.status === 403 || res.status === 407 || res.status >= 500) this.fail(state);
        throw new HttpError("gdelt", res.status, body);
      }
      let count: number | null;
      try {
        count = parseTimeline(body, toSec);
      } catch (e) {
        if (!(e instanceof GdeltEmpty)) throw e;
        // GDELT answers some throttled requests with an empty or stale timeline: a lane that keeps
        // getting them rests like one that was refused.
        this.counts.empty++;
        if (++state.empties >= GDELT_EMPTY_STRIKES) this.refuse(state);
        return null;
      }
      state.empties = 0;
      state.restMs = GDELT_FIRST_REST_MS;
      this.strikes = 0;
      this.sourceRestMs = GDELT_FIRST_SOURCE_REST_MS;
      this.counts.readings++;
      return count;
    });
  }

  private usable(l: LaneState, t: number): boolean {
    return l.restUntil <= t && (l.lane.ready?.() ?? true);
  }

  /** The first lane when it can take the request, otherwise the next of the others in turn. */
  private pick(): LaneState | null {
    const t = this.now();
    if (this.usable(this.lanes[0]!, t)) return this.lanes[0]!;
    const others = this.lanes.length - 1;
    for (let i = 0; i < others; i++) {
      const k = 1 + ((this.turn + i) % others);
      if (this.usable(this.lanes[k]!, t)) {
        this.turn = k % others;
        return this.lanes[k]!;
      }
    }
    return null;
  }

  /** The lane failed: it rests, without a strike against the source. */
  private fail(state: LaneState): void {
    this.counts.failed++;
    this.rest(state);
  }

  /** GDELT refused the lane: it rests, and refusals on several lanes in a row rest the source. */
  private refuse(state: LaneState, retryAfter?: number): void {
    this.counts.refused++;
    this.rest(state, retryAfter);
    if (++this.strikes >= gdeltSourceStrikes(this.lanes.length)) {
      this.sourceRestUntil = this.now() + this.sourceRestMs;
      this.sourceRestMs = Math.min(this.sourceRestMs * 2, GDELT_MAX_REST_MS);
      this.strikes = 0;
    }
  }

  private rest(state: LaneState, retryAfter?: number): void {
    const ms = Math.min(GDELT_MAX_REST_MS, Math.max(state.restMs, retryAfter ?? 0));
    state.restUntil = this.now() + ms;
    state.restMs = Math.min(state.restMs * 2, GDELT_MAX_REST_MS);
    state.empties = 0;
  }

  private gap(): number {
    return Math.round(GDELT_MIN_GAP_MS + this.random() * (GDELT_MAX_GAP_MS - GDELT_MIN_GAP_MS));
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
