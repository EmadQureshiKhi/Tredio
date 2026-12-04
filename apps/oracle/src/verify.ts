// A signer's own measurement. For every reading a proposal carries, the signer checks that its
// window is the method's and that its terms are the ones the trend's listing binds (see the SDK's
// terms.ts), then sends the same request for the same window itself and counts again. It signs an
// item only when:
// - the readings it could not count itself (Nansen always; LunarCrush without a key or once the
//   day's allowance is spent; any source that did not answer in time) carry at most
//   MAX_UNVERIFIED_SHARE of the index, and
// - the index from its own counts (and the proposal's for the rest) is within INDEX_TOLERANCE_POINTS
//   of the proposed index.
// A reading whose window or terms are not the method's is refused outright. A source that is slow,
// resting or down only leaves its reading unverified; counts keep going in the background after the
// signer answers, so the next proposal finds them cached.
import {
  type BoundTerms,
  blueskyQuery,
  blueskySearchUrl,
  boundTerms,
  GdeltEmpty,
  gdeltQuery,
  gdeltTimelineUrl,
  hnSearchUrl,
  hnTerms,
  LUNARCRUSH_API,
  LunarcrushNoReading,
  lunarcrushSeriesUrl,
  type Method,
  measure,
  parseBlueskyHits,
  parseHnHits,
  parseLunarcrushSeries,
  parseTimeline,
  parseWikipediaViews,
  type Reading,
  type ReadingRef,
  type Readings,
  type RegistryView,
  type ReviewBodies,
  readRef,
  refBinding,
  reviewMatches,
  type SourceName,
  type ListedTrend,
  unitsToPoints,
  utcDay,
  WIKIPEDIA_PROJECT,
  wikipediaViewsUrl,
  windowProblem,
  fadeFactor,
} from "@tredio/sdk";
import { assetClassOf } from "./plan";
import { parseListing, parseReport, type Proposal } from "./proposal";

/**
 * How far a signer's own index may be from the proposed one, in points. A reading counted again
 * over its exact window comes back the same, up to posts indexed late or deleted since (on the
 * live trends of 2026-12-03, six of seven Bluesky windows came back identical after 16 and 47
 * minutes and one by one post in 625; Hacker News windows came back identical). A 1% difference in every source
 * moves the index by under 0.2 points; one post either way moves a source with ten or more posts
 * by at most 1.3 points of its component, so 0.65 of the index at the half cap. Only single-digit
 * counts can differ by more than a point, and then the item waits for the collector's next reading.
 */
export const INDEX_TOLERANCE_POINTS = 1;
/**
 * The largest share of an index a signer signs without having counted it itself. Equal to the
 * method's cap on one source: any one source a signer cannot count (LunarCrush for the keyless
 * enclave, GDELT while it refuses a host's address, Nansen for everyone) is acceptable alone, and a
 * proposal whose unchecked sources carry more than half of the index is not signed.
 */
export const MAX_UNVERIFIED_SHARE = 0.5;
/** Wikimedia asks automated clients to name themselves with a way to reach them. */
export const WIKIMEDIA_USER_AGENT = "TredioOracleSigner/1.0 (https://tredio.bid; security@tredio.bid)";

export type Outcome = { kind: "value"; value: number } | { kind: "unavailable"; reason: string };

/** A source refused or rate-limited this signer: its lane rests. */
class Resting extends Error {}

/**
 * One source's requests: one at a time, at least `spacingMs` apart, each bounded by a timeout. A
 * refusal (429, or GDELT's plea) rests the lane for its Retry-After or a backoff that doubles up to
 * an hour, and while it rests every request is answered "unavailable" at once.
 */
class Lane {
  private queue: Promise<unknown> = Promise.resolve();
  private nextAt = 0;
  private restUntil = 0;
  private restMs: number;
  private waiting = 0;

  constructor(
    readonly name: string,
    private readonly spacingMs: () => number,
    private readonly firstRestMs: number,
    private readonly clock: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
    private readonly maxWaiting = 200,
  ) {
    this.restMs = firstRestMs;
  }

  get resting(): boolean {
    return this.clock() < this.restUntil;
  }

  rest(retryAfterMs?: number): void {
    const ms = Math.min(3_600_000, Math.max(this.restMs, retryAfterMs ?? 0));
    this.restUntil = this.clock() + ms;
    this.restMs = Math.min(this.restMs * 2, 3_600_000);
  }

  ok(): void {
    this.restMs = this.firstRestMs;
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.resting) return Promise.reject(new Resting(`${this.name}: resting after a refusal`));
    if (this.waiting >= this.maxWaiting) return Promise.reject(new Resting(`${this.name}: too many requests waiting`));
    this.waiting++;
    const job = this.queue.then(async () => {
      if (this.resting) throw new Resting(`${this.name}: resting after a refusal`);
      const wait = this.nextAt - this.clock();
      if (wait > 0) await this.sleep(wait);
      try {
        return await fn();
      } finally {
        this.nextAt = this.clock() + this.spacingMs();
      }
    });
    const settled = job.finally(() => this.waiting--);
    this.queue = settled.catch(() => undefined);
    return settled;
  }
}

class HttpRefusal extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | undefined,
    message: string,
  ) {
    super(message);
  }
}

export interface VerifierOptions {
  fetchImpl?: typeof fetch;
  /** Milliseconds. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * LunarCrush API keys (the collector's); each count goes through the one with the most calls left.
   * Without any, LunarCrush readings stay unverified.
   */
  lunarcrushKeys?: readonly string[];
  /** One more key, as a single setting. */
  lunarcrushKey?: string;
  /** This signer stops counting LunarCrush readings once its keys have this many calls left together, leaving them to the collector. */
  lunarcrushMinRemaining?: number;
  lunarcrushApi?: string;
  /** Where the AI reviews a listing recorded can be read (the backend's GET /v1/reviews/<hash>), or null. */
  reviewsUrl?: string | null;
  /** Gaps between requests per source (ms), for tests. */
  spacingMs?: Partial<Record<CountedSource, number>>;
  requestTimeoutMs?: number;
}

/** The sources a signer counts again itself. */
export type CountedSource = "bluesky" | "hn" | "gdelt" | "wikipedia" | "lunarcrush";

/** Calls LunarCrush may have left for the day before signers stop counting, so the collector keeps the rest. */
export const LUNARCRUSH_SIGNER_MIN_REMAINING = 60;

interface Cached {
  outcome: Outcome;
  /** Milliseconds: when the entry may be dropped (a value) or asked again (unavailable). */
  until: number;
}

const MAX_CACHE = 20_000;
/** How long an unavailable answer is kept before the same reading is asked again. */
const RETRY_AFTER_MS = 120_000;
/** A LunarCrush count that failed for good for its window (another topic, no data, missing hours, a paid topic): not asked again for six hours. */
export const LUNARCRUSH_REFUSED_RETRY_MS = 6 * 3_600_000;
/** Any other failed LunarCrush count (a timeout, a rest, a 5xx): asked again in fifteen minutes. */
export const LUNARCRUSH_RETRY_MS = 15 * 60_000;

/**
 * When a failed count is asked again. Most sources are free, so two minutes. LunarCrush's calls are a
 * fixed pool the collector and every signer share, and each signer asks again on its own: a failure
 * there waits longer, so one reading that cannot be counted again never drains the pool.
 */
export function retryAfterMs(source: CountedSource, message: string): number {
  if (source !== "lunarcrush") return RETRY_AFTER_MS;
  return /asked for|answered for|no data|hourly buckets|paid plan|no topic/i.test(message) ? LUNARCRUSH_REFUSED_RETRY_MS : LUNARCRUSH_RETRY_MS;
}

/** What a signer counted for one trend's readings. */
export interface ItemCheck {
  readings: Readings;
  crypto: boolean;
  /** The report's observation time (unix seconds). */
  observedAt: number;
  /** The proposed index, in points. */
  points: number;
  terms: BoundTerms;
}

export interface Verdict {
  /** Null when the signer may sign this item, else why not. */
  reason: string | null;
  /** Sources counted again and the values found. */
  counted: Partial<Record<SourceName, number>>;
  /** Sources in the index this signer could not count, with why. */
  unverified: Partial<Record<SourceName, string>>;
  unverifiedShare: number;
  /** The index from this signer's own counts, or null when nothing could be compared. */
  ownPoints: number | null;
}

export class Verifier {
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly lanes: Record<CountedSource, Lane>;
  private readonly cache = new Map<string, Cached>();
  private readonly pending = new Map<string, Promise<Outcome>>();
  private readonly reviews = new Map<string, { value: ReviewBodies | "unavailable"; until: number }>();
  private readonly lunarcrushKeys: Array<{ key: string; remaining: number | null; resetAt: number | null; outUntil: number; outReason: string }>;
  /** Unix ms until which LunarCrush is not asked: the keys' calls down to what this signer leaves the collector. */
  private lunarcrushPausedUntil = 0;
  private lunarcrushPause = "";
  /** Counts by outcome, for /health. */
  readonly stats = { counted: 0, cached: 0, unavailable: 0, refusals: 0, reviews: 0 };

  constructor(private readonly o: VerifierOptions = {}) {
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.clock = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const gap = (k: keyof NonNullable<VerifierOptions["spacingMs"]>, d: () => number) => () => o.spacingMs?.[k] ?? d();
    this.lanes = {
      // Bluesky's AppView allows 3,000 requests per 5 minutes per address; Algolia 10,000 an hour;
      // Wikimedia 200 a minute for a client that names itself; GDELT one every 5 seconds (and it
      // refuses bursts); LunarCrush spends one of the account's daily calls a request.
      bluesky: new Lane("bluesky", gap("bluesky", () => 1_000), 60_000, this.clock, this.sleep),
      hn: new Lane("hn", gap("hn", () => 500), 60_000, this.clock, this.sleep),
      wikipedia: new Lane("wikipedia", gap("wikipedia", () => 600), 60_000, this.clock, this.sleep),
      gdelt: new Lane("gdelt", gap("gdelt", () => 6_000 + Math.random() * 4_000), 120_000, this.clock, this.sleep, 50),
      lunarcrush: new Lane("lunarcrush", gap("lunarcrush", () => 1_500), 60_000, this.clock, this.sleep, 100),
    };
    const keys = [...new Set([...(o.lunarcrushKeys ?? []), ...(o.lunarcrushKey ? [o.lunarcrushKey] : [])].map((k) => k.trim()).filter(Boolean))];
    this.lunarcrushKeys = keys.map((key) => ({ key, remaining: null, resetAt: null, outUntil: 0, outReason: "" }));
  }

  get hasLunarcrush(): boolean {
    return this.lunarcrushKeys.length > 0;
  }

  /** Adds keys found after start (the enclave reads its keys from Secret Manager once it is up). */
  addLunarcrushKeys(keys: readonly string[]): number {
    for (const raw of keys) {
      const key = raw.trim();
      if (key && !this.lunarcrushKeys.some((k) => k.key === key)) this.lunarcrushKeys.push({ key, remaining: null, resetAt: null, outUntil: 0, outReason: "" });
    }
    return this.lunarcrushKeys.length;
  }

  /** The calls this signer's LunarCrush keys have left together, from their last answers (null before any). */
  get lunarcrushRemaining(): number | null {
    const known = this.lunarcrushKeys.filter((k) => k.remaining !== null && k.outUntil <= this.clock());
    return known.length > 0 ? known.reduce((a, k) => a + k.remaining!, 0) : null;
  }

  private async get(lane: Lane, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Headers }> {
    return lane.run(async () => {
      const res = await this.fetchImpl(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(this.o.requestTimeoutMs ?? 15_000) });
      const body = await res.text();
      const retry = Number(res.headers.get("retry-after"));
      const retryAfterMs = Number.isFinite(retry) && retry > 0 ? retry * 1000 : undefined;
      if (res.status === 429 || /^\s*please limit requests/i.test(body)) {
        lane.rest(retryAfterMs);
        throw new HttpRefusal(429, retryAfterMs, `${lane.name}: rate limited`);
      }
      if (res.status >= 500) throw new HttpRefusal(res.status, undefined, `${lane.name}: HTTP ${res.status}`);
      lane.ok();
      return { status: res.status, body, headers: res.headers };
    });
  }

  private remember(key: string, outcome: Outcome, untilMs: number): Outcome {
    if (this.cache.size >= MAX_CACHE) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { outcome, until: untilMs });
    if (outcome.kind === "value") this.stats.counted++;
    else this.stats.unavailable++;
    return outcome;
  }

  /** The cached outcome for `key` when it is still good, else null. */
  private cached(key: string): Outcome | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (this.clock() >= hit.until) {
      this.cache.delete(key);
      return null;
    }
    return hit.outcome;
  }

  /** Counts one reading again over its ref's window (or joins a count already under way). */
  count(source: CountedSource, ref: ReadingRef): Promise<Outcome> {
    const terms = source === "wikipedia" ? `${ref.project ?? WIKIPEDIA_PROJECT}/${ref.article}` : source === "lunarcrush" ? `topic:${ref.topic}` : JSON.stringify(ref.keywords ?? []);
    const key = `${source}|${ref.from}|${ref.to}|${terms}`;
    const hit = this.cached(key);
    if (hit) {
      this.stats.cached++;
      return Promise.resolve(hit);
    }
    const running = this.pending.get(key);
    if (running) return running;
    // A value stays good while the reading can still count (a week covers every window); a failure is asked again later (retryAfterMs).
    const keep = this.clock() + 7 * 86_400_000;
    const job = this.countNow(source, ref)
      .then((value): Outcome => this.remember(key, { kind: "value", value }, keep))
      .catch((e: Error): Outcome => this.remember(key, { kind: "unavailable", reason: e.message.slice(0, 160) }, this.clock() + retryAfterMs(source, e.message)))
      .finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }

  private async countNow(source: CountedSource, ref: ReadingRef): Promise<number> {
    const keywords = ref.keywords ?? [];
    if (source === "bluesky") {
      const q = blueskyQuery(keywords);
      if (q === null) throw new Error("bluesky: no keyword to search");
      return parseBlueskyHits(this.json(await this.get(this.lanes.bluesky, blueskySearchUrl(q, ref.from, ref.to)), "bluesky"));
    }
    if (source === "hn") {
      const terms = hnTerms(keywords);
      if (terms.length === 0) throw new Error("hn: no keyword to search");
      let total = 0;
      for (const term of terms) total += parseHnHits(this.json(await this.get(this.lanes.hn, hnSearchUrl(term, ref.from, ref.to)), "hn"));
      return total;
    }
    if (source === "gdelt") {
      const q = gdeltQuery(keywords);
      if (q === null) throw new Error("gdelt: no keyword to search");
      const res = await this.get(this.lanes.gdelt, gdeltTimelineUrl(q, ref.from, ref.to));
      if (res.status >= 400) throw new Error(`gdelt: HTTP ${res.status}`);
      try {
        return parseTimeline(res.body, ref.to);
      } catch (e) {
        if (e instanceof GdeltEmpty) throw new Error(e.message);
        throw e;
      }
    }
    if (source === "wikipedia") {
      const url = wikipediaViewsUrl(ref.article ?? "", utcDay(ref.from), ref.project ?? WIKIPEDIA_PROJECT);
      const res = await this.get(this.lanes.wikipedia, url, { "user-agent": WIKIMEDIA_USER_AGENT });
      // A finished day with no row: the article had no views, or does not exist under that title.
      if (res.status === 404) return 0;
      return parseWikipediaViews(this.json(res, "wikipedia"));
    }
    return this.countLunarcrush(ref);
  }

  private json(res: { status: number; body: string }, source: string): unknown {
    if (res.status >= 400) throw new Error(`${source}: HTTP ${res.status}`);
    try {
      return JSON.parse(res.body);
    } catch {
      throw new Error(`${source}: response is not JSON`);
    }
  }

  /**
   * LunarCrush through the keys, each count through the usable one with the most calls left. Every
   * answer says how many calls its key has left; once the keys have LUNARCRUSH_SIGNER_MIN_REMAINING or
   * fewer together, this signer stops counting until the earliest reset, so the collector can still
   * take readings (the signer leaves them unverified meanwhile). A key LunarCrush refuses (401, 403)
   * sits out an hour. A 402 passes the count to the next key; a key refused what another answered sits
   * out a day (its plan is the limit), and a topic every key is refused stays unverified.
   */
  private async countLunarcrush(ref: ReadingRef): Promise<number> {
    if (!this.hasLunarcrush) throw new Error("lunarcrush: this signer has no key");
    if (!ref.topic) throw new Error("lunarcrush: no topic");
    if (this.clock() < this.lunarcrushPausedUntil) throw new Error(this.lunarcrushPause);
    const tried = new Set<(typeof this.lunarcrushKeys)[number]>();
    const refusedPlan: Array<(typeof this.lunarcrushKeys)[number]> = [];
    for (;;) {
      const now = this.clock();
      const usable = this.lunarcrushKeys.filter((k) => k.outUntil <= now && !tried.has(k));
      if (usable.length === 0) throw new Error(refusedPlan.length > 0 ? "lunarcrush: the topic needs a paid plan" : "lunarcrush: every key is out");
      const k = usable.reduce((best, x) => ((x.remaining ?? Number.POSITIVE_INFINITY) > (best.remaining ?? Number.POSITIVE_INFINITY) ? x : best));
      tried.add(k);
      const res = await this.get(this.lanes.lunarcrush, lunarcrushSeriesUrl(ref.topic, ref.from, ref.to, this.o.lunarcrushApi ?? LUNARCRUSH_API), { authorization: `Bearer ${k.key}` });
      const remaining = Number(res.headers.get("x-rate-limit-day-remaining"));
      const reset = Number(res.headers.get("x-rate-limit-day-reset"));
      if (res.headers.has("x-rate-limit-day-remaining") && Number.isFinite(remaining)) k.remaining = remaining;
      if (Number.isFinite(reset) && reset > 0) k.resetAt = reset * 1000;
      if (res.status === 401 || res.status === 403) {
        k.outUntil = this.clock() + 3_600_000;
        k.outReason = `key refused (HTTP ${res.status})`;
        continue;
      }
      if (res.status === 402) {
        refusedPlan.push(k);
        continue;
      }
      for (const r of refusedPlan) {
        r.outUntil = this.clock() + 86_400_000;
        r.outReason = "its plan does not cover this endpoint (402)";
      }
      this.pauseWhenLow();
      try {
        return parseLunarcrushSeries(this.json(res, "lunarcrush"), ref.topic, ref.from, ref.to);
      } catch (e) {
        if (e instanceof LunarcrushNoReading) throw new Error(e.message);
        throw e;
      }
    }
  }

  /** Stops counting LunarCrush while the usable keys, every one of them read, have the collector's share or less left together. */
  private pauseWhenLow(): void {
    const now = this.clock();
    const usable = this.lunarcrushKeys.filter((k) => k.outUntil <= now);
    if (usable.length === 0 || usable.some((k) => k.remaining === null)) return;
    if (usable.reduce((a, k) => a + k.remaining!, 0) > (this.o.lunarcrushMinRemaining ?? LUNARCRUSH_SIGNER_MIN_REMAINING)) return;
    const resets = usable.map((k) => k.resetAt).filter((r): r is number => r !== null && r > now);
    this.lunarcrushPausedUntil = resets.length > 0 ? Math.min(...resets) : now + 3_600_000;
    this.lunarcrushPause = "lunarcrush: the keys' remaining calls are kept for the collector";
  }

  /**
   * The AI review a listing recorded, read from `reviewsUrl` and kept for good once its bodies hash
   * to the recorded values; null when the listing recorded none, "unavailable" when it cannot be read
   * now (asked again a minute later) or does not match.
   */
  async review(t: ListedTrend, timeoutMs = 4_000): Promise<ReviewBodies | null | "unavailable"> {
    if (!t.reviewRequestHash || !t.reviewResponseHash) return null;
    const hash = t.reviewResponseHash.toLowerCase();
    const hit = this.reviews.get(hash);
    if (hit && (hit.value !== "unavailable" || this.clock() < hit.until)) return hit.value;
    if (!this.o.reviewsUrl) return "unavailable";
    let value: ReviewBodies | "unavailable" = "unavailable";
    let until = this.clock() + 60_000;
    try {
      const res = await this.fetchImpl(`${this.o.reviewsUrl.replace(/\/$/, "")}/v1/reviews/${hash}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const body = (await res.json()) as { request?: unknown; response?: unknown };
        if (typeof body.request === "string" && typeof body.response === "string") {
          const r = { request: body.request, response: body.response };
          if (reviewMatches(r, t.reviewRequestHash, t.reviewResponseHash)) {
            value = r;
            until = Number.POSITIVE_INFINITY;
            this.stats.reviews++;
          } else {
            until = this.clock() + 600_000;
          }
        }
      }
    } catch {
      // Unreachable or slow: asked again in a minute.
    }
    if (this.reviews.size >= 2_000) this.reviews.delete(this.reviews.keys().next().value!);
    this.reviews.set(hash, { value, until });
    return value;
  }

  /** The terms bound to a trend, with its review read if it has one. */
  async terms(t: ListedTrend): Promise<BoundTerms> {
    return boundTerms(t, await this.review(t));
  }

  /**
   * Checks one item: every fresh reading's window and terms, then counts what this signer can count
   * again, waiting until `deadlineMs` at most (counts keep going after it, for the next proposal).
   */
  async check(item: ItemCheck, method: Method, deadlineMs: number, nowSec = Math.floor(this.clock() / 1000)): Promise<Verdict> {
    const verdict: Verdict = { reason: null, counted: {}, unverified: {}, unverifiedShare: 0, ownPoints: null };
    const claimed = measure(item.readings, item.crypto, item.observedAt, method);
    if (claimed.points === null) return { ...verdict, reason: "fewer live sources than the method needs" };
    const jobs: Array<{ source: SourceName; job: Promise<Outcome> }> = [];
    for (const source of ["lunarcrush", "gdelt", "wikipedia", "bluesky", "hn", "nansen"] as const) {
      const r = item.readings[source] as Reading | null | undefined;
      if (!r || (source === "nansen" && !item.crypto)) continue;
      // Only readings that can count at this time matter; an expired one is out of the index anyway.
      if (fadeFactor(item.observedAt - r.observedAt, method[source].maxAgeSec, method.fadeShare) <= 0) continue;
      const ref = readRef(r.ref);
      if (!ref) {
        // Nansen's flows cannot be counted again anyway; any other reading must say what it counted,
        // or the coordinator could pair one true source with an invented one the signers never check.
        if (source === "nansen") {
          verdict.unverified[source] = "Nansen readings cannot be counted again";
          continue;
        }
        return { ...verdict, reason: `${source} reading names no window or terms to count it again` };
      }
      const window = windowProblem(source, r, ref, nowSec);
      if (window) return { ...verdict, reason: `${source} reading: ${window}` };
      const binding = refBinding(source, ref, item.terms);
      if (binding === "unbound") return { ...verdict, reason: `${source} reading: its terms are not the ones the trend's listing binds` };
      if (binding === "unknown") {
        verdict.unverified[source] = "the trend's review could not be read";
        continue;
      }
      if (source === "nansen") {
        verdict.unverified[source] = "Nansen readings cannot be counted again";
        continue;
      }
      if (source === "lunarcrush" && !this.hasLunarcrush) {
        verdict.unverified[source] = "this signer has no LunarCrush key";
        continue;
      }
      jobs.push({ source, job: this.count(source, ref) });
    }
    const settled = new Map<SourceName, Outcome>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadlineMs - this.clock()));
    });
    await Promise.race([Promise.all(jobs.map(async (j) => settled.set(j.source, await j.job))), deadline]);
    clearTimeout(timer);
    const own: Readings = { ...item.readings };
    for (const { source } of jobs) {
      const o = settled.get(source);
      if (!o) verdict.unverified[source] = "still counting";
      else if (o.kind === "unavailable") verdict.unverified[source] = o.reason;
      else {
        verdict.counted[source] = o.value;
        own[source] = { ...(item.readings[source] as Reading), value: o.value };
      }
    }
    verdict.unverifiedShare = Object.keys(verdict.unverified).reduce((a, s) => a + (claimed.shares[s as SourceName] ?? 0), 0);
    if (verdict.unverifiedShare > MAX_UNVERIFIED_SHARE + 1e-9) {
      return { ...verdict, reason: `sources this signer could not count carry ${Math.round(verdict.unverifiedShare * 100)}% of the index (${Object.keys(verdict.unverified).join(", ")})` };
    }
    const mine = measure(own, item.crypto, item.observedAt, method);
    verdict.ownPoints = mine.points;
    if (mine.points === null || Math.abs(mine.points - item.points) > INDEX_TOLERANCE_POINTS + 1e-9) {
      const found = Object.entries(verdict.counted)
        .map(([s, v]) => `${s} ${v} (sent ${(item.readings[s as SourceName] as Reading).value})`)
        .join(", ");
      return { ...verdict, reason: `index ${item.points} is not within ${INDEX_TOLERANCE_POINTS} of this signer's ${mine.points} from its own counts: ${found}` };
    }
    return verdict;
  }
}

/**
 * Counts every item of a proposal that passed the checks on its bytes (proposal.ts), all at once
 * and within `deadlineMs`. Null when every item may be signed; else the refusals, each naming its
 * update (`update 3: ...; update 7: ...`) so the coordinator drops those and asks again for the rest.
 */
export async function verifyProposal(
  p: Proposal,
  chain: RegistryView,
  verifier: Verifier,
  listingOf: (number: number) => Promise<ListedTrend>,
  method: Method,
  deadlineMs: number,
): Promise<{ reason: string | null; verdicts: Verdict[] }> {
  if (p.kind === "listing") {
    const l = parseListing(Buffer.from(p.bytes, "base64"));
    const terms = await verifier.terms({ identifier: l.identifier, asset: l.asset, reviewRequestHash: l.reviewRequestHash, reviewResponseHash: l.reviewResponseHash });
    const v = await verifier.check({ readings: p.readings, crypto: assetClassOf(l.identifier) === "crypto", observedAt: l.observedAt, points: unitsToPoints(l.index), terms }, method, deadlineMs);
    return { reason: v.reason, verdicts: [v] };
  }
  const r = parseReport(Buffer.from(p.bytes, "base64"));
  const verdicts = await Promise.all(
    r.updates.map(async (u, i) => {
      const item = p.items[i]!;
      const live = chain.trends.find((t) => t.slot === u.slot && t.number === u.number)!;
      const terms = await verifier.terms(await listingOf(live.number));
      return verifier.check({ readings: item.readings, crypto: assetClassOf(live.id) === "crypto", observedAt: r.observedAt, points: unitsToPoints(u.index), terms }, method, deadlineMs);
    }),
  );
  const refused = verdicts.flatMap((v, i) => (v.reason ? [`update ${i}: ${v.reason}`] : []));
  return { reason: refused.length ? refused.join("; ") : null, verdicts };
}
