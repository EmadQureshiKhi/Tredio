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
//
// What a count costs: every value is kept for as long as its reading can count (held until its source
// sends a newer one, so a week past its window's end, within the cache's size), and a host keeps them across restarts (snapshot and restore, saved by
// signer-server.ts under STATE_DIR), so each reading is fetched once per signer. A failed count is
// asked again on a backoff that doubles per failure (retryAfterMs); a failure that cost no call (a
// resting lane, LunarCrush paused for the collector) waits exactly until the rest ends; an answer that
// cannot change for that window (another topic, a paid topic) is never asked again for it; and a
// LunarCrush window is tried at most LUNARCRUSH_MAX_ATTEMPTS times. The one deliberate second fetch is
// the recount: a value that would refuse an item, counted more than RECOUNT_AFTER_MS ago, is counted
// once more (at most once per RECOUNT_EVERY_MS per window) and the item is decided on the new count.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  type BoundTerms,
  blueskyCountsAuthors,
  blueskyQuery,
  blueskySearchUrl,
  countBlueskyAuthors,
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
  readingCounts,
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
  SOURCE_MAX_AGE_SEC,
  type SourceName,
  type ListedTrend,
  unitsToPoints,
  utcDay,
  WIKIPEDIA_PROJECT,
  wikipediaViewsUrl,
  windowProblem,
} from "@tredio/sdk";
import { assetClassOf } from "./plan";
import { listedAtOf, parseListing, parseReport, type Proposal } from "./proposal";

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

/**
 * A count that could not be made. `called` says whether it cost a request; `retryAtMs` (unix ms)
 * names when asking again can help (a lane's rest, LunarCrush's pause), and `permanent` says the
 * answer for this window cannot change, so it is not asked again while the reading can count.
 */
class CountFailure extends Error {
  constructor(
    message: string,
    readonly kind: string,
    readonly o: { called: boolean; retryAtMs?: number; permanent?: boolean },
  ) {
    super(message);
  }
}

/** A source refused or rate-limited this signer: its lane rests, and nothing is asked until `retryAtMs`. */
class Resting extends CountFailure {
  constructor(message: string, retryAtMs: number) {
    super(message, "resting", { called: false, retryAtMs });
  }
}

/**
 * One source's requests: one at a time, at least `spacingMs` apart, each bounded by a timeout. A
 * refusal (429, or GDELT's plea) rests the lane for its Retry-After or a backoff that doubles up to
 * an hour, and while it rests every request is answered "unavailable" at once, without a call.
 */
class Lane {
  private queue: Promise<unknown> = Promise.resolve();
  private nextAt = 0;
  restUntil = 0;
  restMs: number;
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
    if (this.resting) return Promise.reject(new Resting(`${this.name}: resting after a refusal`, this.restUntil));
    if (this.waiting >= this.maxWaiting) return Promise.reject(new Resting(`${this.name}: too many requests waiting`, this.clock() + 30_000));
    this.waiting++;
    const job = this.queue.then(async () => {
      if (this.resting) throw new Resting(`${this.name}: resting after a refusal`, this.restUntil);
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
  /** Structured log lines (every LunarCrush count is logged, with the key's fingerprint, never the key). */
  log?: (fields: Record<string, unknown>, msg: string) => void;
}

/** The sources a signer counts again itself. */
export type CountedSource = "bluesky" | "hn" | "gdelt" | "wikipedia" | "lunarcrush";
const COUNTED: readonly CountedSource[] = ["bluesky", "hn", "gdelt", "wikipedia", "lunarcrush"];

/** Calls LunarCrush may have left for the day before signers stop counting, so the collector keeps the rest. */
export const LUNARCRUSH_SIGNER_MIN_REMAINING = 60;

interface Cached {
  outcome: Outcome;
  /** Unix ms: until when the outcome stands (a value: the reading's life; a failure: when it is asked again). */
  until: number;
  /** Unix ms: when the reading stops counting anywhere, so the entry is dropped. */
  life: number;
  /** Unix ms: when this outcome was found. */
  at: number;
  /** Failed counts in a row that cost a request (a value resets it). */
  attempts: number;
  /** Unix ms of the last deliberate recount of this window, if any. */
  recountedAt?: number;
}

const MAX_CACHE = 20_000;
/** At most this many entries are saved, the newest first; live readings need a few hundred. */
export const MAX_SAVED_ENTRIES = 5_000;
/** A value is kept this long past the end of its reading's life anyway (margin for a reading stamped after its window). */
const LIFE_MARGIN_MS = 6 * 3_600_000;
/** How long a count is kept past its window's end while its reading may still be held (7 days). */
const HELD_COUNT_LIFE_MS = 7 * 86_400_000;
/** How long an unavailable answer from a free source is kept before the same reading is asked again (doubling per failure). */
const RETRY_AFTER_MS = 120_000;
const MAX_RETRY_MS = 3_600_000;
/** GDELT answered with nothing usable (`{}`, an index that is behind): asked again after ten minutes, doubling. */
const INCOMPLETE_RETRY_MS = 600_000;
/** A LunarCrush count that failed for its window (no data, missing hours): not asked again for six hours, doubling. */
export const LUNARCRUSH_REFUSED_RETRY_MS = 6 * 3_600_000;
/** Any other failed LunarCrush count (a timeout, a rest, a 5xx): asked again in fifteen minutes, doubling up to six hours. */
export const LUNARCRUSH_RETRY_MS = 15 * 60_000;
/** Requests a signer spends on one LunarCrush window that keeps failing; after that it waits for the next reading. */
export const LUNARCRUSH_MAX_ATTEMPTS = 3;
/** A value that would refuse an item is counted again only if it is older than this... */
export const RECOUNT_AFTER_MS = 10 * 60_000;
/** ...and at most once in this long per window. */
export const RECOUNT_EVERY_MS = 30 * 60_000;

/**
 * When a failed count is asked again, after its `attempts`-th failure in a row. Most sources are free:
 * two minutes, doubling up to an hour. LunarCrush's calls are a fixed pool the collector and every
 * signer share: an outage waits fifteen minutes, doubling up to six hours, and an answer with no
 * reading for the window six hours, so one reading that cannot be counted again never drains the pool.
 */
export function retryAfterMs(source: CountedSource, message: string, attempts = 1): number {
  const k = 2 ** Math.min(10, Math.max(0, attempts - 1));
  if (source === "lunarcrush") {
    if (/asked for|answered for|no data|hourly buckets|paid plan|no topic/i.test(message)) return LUNARCRUSH_REFUSED_RETRY_MS * k;
    return Math.min(LUNARCRUSH_RETRY_MS * k, LUNARCRUSH_REFUSED_RETRY_MS);
  }
  if (source === "gdelt" && /gdelt: (no timeline|index)/.test(message)) return Math.min(INCOMPLETE_RETRY_MS * k, MAX_RETRY_MS);
  return Math.min(RETRY_AFTER_MS * k, MAX_RETRY_MS);
}

/** A short, stable name for a key in /health and the logs: the first 8 hex characters of its SHA-256, never the key. */
export function keyFingerprint(key: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(key))).slice(0, 8);
}

/** Why a count failed, as /health counts it. */
function failureKind(e: unknown): string {
  if (e instanceof CountFailure) return e.kind;
  if (e instanceof HttpRefusal) return e.status === 429 ? "rate-limited" : "server-error";
  if (e instanceof LunarcrushNoReading || e instanceof GdeltEmpty) return "no-reading";
  const err = e as Error;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return "timeout";
  const m = /HTTP (\d)\d\d/.exec(err?.message ?? "");
  if (m) return `http-${m[1]}xx`;
  if (/malformed|not JSON/.test(err?.message ?? "")) return "malformed";
  if (err instanceof TypeError) return "network";
  return "other";
}

/** The hourly contributors LunarCrush answered for [from, to), and how many hours carried no count, for the log. */
function lunarcrushHours(json: unknown, fromSec: number, toSec: number): { answered: string | null; hours: Array<number | null>; absent: number } {
  const j = json as { config?: { topic?: unknown }; data?: unknown } | null;
  const hours: Array<number | null> = Array.from({ length: Math.max(0, Math.round((toSec - fromSec) / 3_600)) }, () => null);
  let absent = 0;
  if (j && Array.isArray(j.data)) {
    for (const row of j.data as Array<Record<string, unknown>>) {
      const i = typeof row?.time === "number" ? Math.floor((row.time - fromSec) / 3_600) : -1;
      if (i < 0 || i >= hours.length) continue;
      if (row.contributors_created === undefined) absent++;
      hours[i] = typeof row.contributors_created === "number" ? row.contributors_created : 0;
    }
  }
  return { answered: typeof j?.config?.topic === "string" ? j.config.topic : null, hours, absent };
}

/** What a signer counted for one trend's readings. */
export interface ItemCheck {
  readings: Readings;
  crypto: boolean;
  /** The report's observation time (unix seconds). */
  observedAt: number;
  /** When the trend was listed (unix seconds; the slot's `created_at`, or a proposed listing's own observation time): it decides the trend's scale. */
  listedAt: number;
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
  /**
   * The item is refused only because counts this signer started are not back yet: with them it may
   * well sign at the next proposal, so the coordinator need not ask another signer in its place.
   */
  counting?: boolean;
  /** Sources this signer counted once more because its earlier count disagreed (task: the recount). */
  recounted?: SourceName[];
}

/** Per-source counters for /health. */
export interface SourceCounters {
  /** Requests sent. */
  calls: number;
  /** Counts that found a value. */
  values: number;
  /** Counts that cost a request and failed, by why. */
  failures: Record<string, number>;
  /** Counts answered without a request (a resting lane, a pause, nothing to search), by why. */
  noCall: Record<string, number>;
  /** Counts answered from the cache, and counts that joined one already under way. */
  cacheHits: number;
  joined: number;
  /** Deliberate recounts of a window whose earlier count disagreed. */
  recounts: number;
}

interface LunarKey {
  key: string;
  fp: string;
  remaining: number | null;
  resetAt: number | null;
  outUntil: number;
  outReason: string;
  calls: number;
  ok: number;
}

/** What a host saves across restarts (no key: LunarCrush keys are named by fingerprint). */
export interface VerifierSnapshot {
  v: 1;
  savedAt: number;
  counts: Array<[string, Cached]>;
  lanes: Partial<Record<CountedSource, { restUntil: number; restMs: number }>>;
  lunarcrush: { pausedUntil: number; pause: string; keys: Array<{ fp: string; remaining: number | null; resetAt: number | null; outUntil: number; outReason: string }> };
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const finiteOrNull = (x: unknown): x is number | null => x === null || finite(x);

/** A saved entry, if it is well formed. */
function cachedFrom(raw: unknown): Cached | null {
  const c = raw as Partial<Cached> | null;
  if (!c || typeof c !== "object" || !c.outcome || typeof c.outcome !== "object") return null;
  const o = c.outcome as Outcome;
  const outcome: Outcome | null =
    o.kind === "value" && finite(o.value) && o.value >= 0 ? { kind: "value", value: o.value } : o.kind === "unavailable" && typeof o.reason === "string" ? { kind: "unavailable", reason: o.reason.slice(0, 200) } : null;
  if (!outcome || !finite(c.until) || !finite(c.life) || !finite(c.at) || !Number.isInteger(c.attempts) || c.attempts! < 0 || c.attempts! > 1_000) return null;
  if (c.recountedAt !== undefined && !finite(c.recountedAt)) return null;
  return { outcome, until: c.until, life: c.life, at: c.at, attempts: c.attempts!, ...(c.recountedAt !== undefined ? { recountedAt: c.recountedAt } : {}) };
}

export class Verifier {
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly lanes: Record<CountedSource, Lane>;
  private readonly cache = new Map<string, Cached>();
  private readonly pending = new Map<string, Promise<Outcome>>();
  private readonly recounting = new Map<string, Promise<Outcome>>();
  private readonly reviews = new Map<string, { value: ReviewBodies | "unavailable"; until: number }>();
  private readonly lunarcrushKeys: LunarKey[];
  /** Unix ms until which LunarCrush is not asked: the keys' calls down to what this signer leaves the collector. */
  private lunarcrushPausedUntil = 0;
  private lunarcrushPause = "";
  private readonly log: (fields: Record<string, unknown>, msg: string) => void;
  /** Counts by outcome, for /health: values found, answers from the cache, failed counts that cost a request. */
  readonly stats = { counted: 0, cached: 0, unavailable: 0, refusals: 0, reviews: 0 };
  readonly sources: Record<CountedSource, SourceCounters>;
  /** Bumped on every change worth saving. */
  changes = 0;

  constructor(private readonly o: VerifierOptions = {}) {
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.clock = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = o.log ?? (() => {});
    const gap = (k: keyof NonNullable<VerifierOptions["spacingMs"]>, d: () => number) => () => o.spacingMs?.[k] ?? d();
    this.lanes = {
      // Bluesky's AppView allows 3,000 requests per 5 minutes per address (an author count takes up to 200); Algolia 10,000 an hour;
      // Wikimedia 200 a minute for a client that names itself; GDELT one every 5 seconds (and it
      // refuses bursts); LunarCrush spends one of the account's calls a request.
      bluesky: new Lane("bluesky", gap("bluesky", () => 350), 60_000, this.clock, this.sleep),
      hn: new Lane("hn", gap("hn", () => 500), 60_000, this.clock, this.sleep),
      wikipedia: new Lane("wikipedia", gap("wikipedia", () => 600), 60_000, this.clock, this.sleep),
      gdelt: new Lane("gdelt", gap("gdelt", () => 6_000 + Math.random() * 4_000), 120_000, this.clock, this.sleep, 50),
      lunarcrush: new Lane("lunarcrush", gap("lunarcrush", () => 1_500), 60_000, this.clock, this.sleep, 100),
    };
    this.sources = Object.fromEntries(COUNTED.map((s) => [s, { calls: 0, values: 0, failures: {}, noCall: {}, cacheHits: 0, joined: 0, recounts: 0 }])) as unknown as Record<CountedSource, SourceCounters>;
    const keys = [...new Set([...(o.lunarcrushKeys ?? []), ...(o.lunarcrushKey ? [o.lunarcrushKey] : [])].map((k) => k.trim()).filter(Boolean))];
    this.lunarcrushKeys = keys.map((key) => this.newKey(key));
  }

  private newKey(key: string): LunarKey {
    return { key, fp: keyFingerprint(key), remaining: null, resetAt: null, outUntil: 0, outReason: "", calls: 0, ok: 0 };
  }

  get hasLunarcrush(): boolean {
    return this.lunarcrushKeys.length > 0;
  }

  /** Adds keys found after start (the enclave reads its keys from Secret Manager, again every hour); the number of keys, and how many were new. */
  addLunarcrushKeys(keys: readonly string[]): number {
    for (const raw of keys) {
      const key = raw.trim();
      if (key && !this.lunarcrushKeys.some((k) => k.key === key)) this.lunarcrushKeys.push(this.newKey(key));
    }
    return this.lunarcrushKeys.length;
  }

  /** The calls this signer's LunarCrush keys have left together, from their last answers (null before any). */
  get lunarcrushRemaining(): number | null {
    const known = this.lunarcrushKeys.filter((k) => k.remaining !== null && k.outUntil <= this.clock());
    return known.length > 0 ? known.reduce((a, k) => a + k.remaining!, 0) : null;
  }

  /** Each LunarCrush key by fingerprint: requests sent, values, calls left, and why it sits out. */
  get lunarcrushKeyStats(): Array<{ key: string; calls: number; ok: number; remaining: number | null; resetAt: number | null; out: { reason: string; until: number } | null }> {
    const now = this.clock();
    return this.lunarcrushKeys.map((k) => ({ key: k.fp, calls: k.calls, ok: k.ok, remaining: k.remaining, resetAt: k.resetAt, out: k.outUntil > now ? { reason: k.outReason, until: k.outUntil } : null }));
  }

  /** Entries kept in memory, for /health. */
  get cacheSize(): number {
    return this.cache.size;
  }

  private async get(lane: Lane, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: Headers }> {
    return lane.run(async () => {
      this.sources[lane.name as CountedSource].calls++;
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

  private put(key: string, entry: Cached): Outcome {
    if (!this.cache.has(key) && this.cache.size >= MAX_CACHE) this.cache.delete(this.cache.keys().next().value!);
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.changes++;
    return entry.outcome;
  }

  /**
   * How long a count over `ref` is kept (unix ms). A reading counts until its source sends a newer one,
   * so a source that stops answering leaves its last reading in the index: keep the count for its
   * window's end plus HELD_COUNT_LIFE_MS (at least the source's age limit and a margin), and let the
   * cache's size bound evict what newer readings replaced.
   */
  private lifeOf(source: CountedSource, ref: ReadingRef): number {
    return Math.max(this.clock() + 3_600_000, ref.to * 1000 + Math.max(HELD_COUNT_LIFE_MS, SOURCE_MAX_AGE_SEC[source] * 1000 + LIFE_MARGIN_MS));
  }

  /** The entry for `key` while its outcome stands, else null (an expired failure keeps its attempts until the reading's life ends). */
  private cached(key: string): Cached | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    const now = this.clock();
    if (now >= hit.life) {
      this.cache.delete(key);
      return null;
    }
    return now < hit.until ? hit : null;
  }

  private static keyOf(source: CountedSource, ref: ReadingRef): string {
    const terms = source === "wikipedia" ? `${ref.project ?? WIKIPEDIA_PROJECT}/${ref.article}` : source === "lunarcrush" ? `topic:${ref.topic}` : JSON.stringify(ref.keywords ?? []);
    return `${source}|${ref.from}|${ref.to}|${terms}`;
  }

  /** Records a failed count: when to ask again depends on what it cost and whether the answer can change. */
  private failed(key: string, source: CountedSource, e: unknown, prior: Cached | undefined, life: number): Outcome {
    const now = this.clock();
    const reason = ((e as Error)?.message ?? String(e)).slice(0, 160);
    const kind = failureKind(e);
    const c = this.sources[source];
    const base = { outcome: { kind: "unavailable" as const, reason }, life, at: now, ...(prior?.recountedAt !== undefined ? { recountedAt: prior.recountedAt } : {}) };
    if (e instanceof CountFailure && !e.o.called) {
      c.noCall[kind] = (c.noCall[kind] ?? 0) + 1;
      const until = e.o.permanent ? life : Math.min(life, Math.max(now + 1_000, e.o.retryAtMs ?? now + RETRY_AFTER_MS));
      return this.put(key, { ...base, until, attempts: prior?.attempts ?? 0 });
    }
    c.failures[kind] = (c.failures[kind] ?? 0) + 1;
    this.stats.unavailable++;
    const prev = prior?.outcome.kind === "unavailable" ? prior.attempts : 0;
    if (e instanceof HttpRefusal && e.status === 429) {
      // Refused before it was served (LunarCrush does not charge it): no attempt spent, asked again once the lane's rest ends.
      return this.put(key, { ...base, until: Math.min(life, Math.max(now + 1_000, this.lanes[source].restUntil)), attempts: prev });
    }
    const attempts = prev + 1;
    const permanent = e instanceof CountFailure && e.o.permanent === true;
    const spent = source === "lunarcrush" && attempts >= LUNARCRUSH_MAX_ATTEMPTS;
    let until = permanent || spent ? life : Math.min(life, now + retryAfterMs(source, reason, attempts));
    if (e instanceof CountFailure && e.o.retryAtMs !== undefined) until = Math.min(life, Math.max(until, e.o.retryAtMs));
    return this.put(key, { ...base, until, attempts });
  }

  /** Counts one reading again over its ref's window (or answers from what it already found, or joins a count under way). */
  count(source: CountedSource, ref: ReadingRef): Promise<Outcome> {
    const key = Verifier.keyOf(source, ref);
    const hit = this.cached(key);
    if (hit) {
      this.stats.cached++;
      this.sources[source].cacheHits++;
      return Promise.resolve(hit.outcome);
    }
    const running = this.pending.get(key) ?? this.recounting.get(key);
    if (running) {
      this.sources[source].joined++;
      return running;
    }
    const prior = this.cache.get(key);
    const life = this.lifeOf(source, ref);
    const job = this.countNow(source, ref, false)
      .then((value): Outcome => {
        this.stats.counted++;
        this.sources[source].values++;
        return this.put(key, { outcome: { kind: "value", value }, until: life, life, at: this.clock(), attempts: 0, ...(prior?.recountedAt !== undefined ? { recountedAt: prior.recountedAt } : {}) });
      })
      .catch((e: unknown): Outcome => this.failed(key, source, e, prior, life))
      .finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }

  /** Whether a value found for `ref` may be counted once more now: older than RECOUNT_AFTER_MS, and not recounted within RECOUNT_EVERY_MS. */
  mayRecount(source: CountedSource, ref: ReadingRef): boolean {
    const key = Verifier.keyOf(source, ref);
    const hit = this.cached(key);
    if (!hit || hit.outcome.kind !== "value" || this.pending.has(key) || this.recounting.has(key)) return false;
    const now = this.clock();
    return now - hit.at > RECOUNT_AFTER_MS && (hit.recountedAt === undefined || now - hit.recountedAt >= RECOUNT_EVERY_MS);
  }

  /**
   * Counts a window once more, because the value found earlier would refuse an item. The new value
   * replaces the old; if the recount fails, the old value stands. Either way the window is not
   * recounted again for RECOUNT_EVERY_MS.
   */
  recount(source: CountedSource, ref: ReadingRef): Promise<Outcome> {
    const key = Verifier.keyOf(source, ref);
    const running = this.recounting.get(key);
    if (running) return running;
    const old = this.cache.get(key);
    const now = this.clock();
    if (old) {
      old.recountedAt = now;
      this.changes++;
    }
    this.sources[source].recounts++;
    const life = this.lifeOf(source, ref);
    const job = this.countNow(source, ref, true)
      .then((value): Outcome => {
        this.stats.counted++;
        this.sources[source].values++;
        if (old?.outcome.kind === "value") this.log({ source, from: ref.from, to: ref.to, before: old.outcome.value, after: value }, "counted a window once more");
        return this.put(key, { outcome: { kind: "value", value }, until: life, life, at: this.clock(), attempts: 0, recountedAt: now });
      })
      .catch((e: unknown): Outcome => {
        const reason = ((e as Error)?.message ?? String(e)).slice(0, 160);
        const kind = failureKind(e);
        const c = this.sources[source];
        if (e instanceof CountFailure && !e.o.called) c.noCall[kind] = (c.noCall[kind] ?? 0) + 1;
        else c.failures[kind] = (c.failures[kind] ?? 0) + 1;
        return old ? old.outcome : { kind: "unavailable", reason };
      })
      .finally(() => this.recounting.delete(key));
    this.recounting.set(key, job);
    return job;
  }

  private async countNow(source: CountedSource, ref: ReadingRef, recount: boolean): Promise<number> {
    const keywords = ref.keywords ?? [];
    const nothing = (msg: string) => new CountFailure(msg, "no-terms", { called: false, permanent: true });
    if (source === "bluesky") {
      const q = blueskyQuery(keywords, ref.to);
      if (q === null) throw nothing("bluesky: no keyword to search");
      // From the method's switch a reading counts distinct authors (many searches over slices of the window), before it posts (one search).
      if (blueskyCountsAuthors(ref.to)) return (await countBlueskyAuthors(q, ref.from, ref.to, async (url) => this.json(await this.get(this.lanes.bluesky, url), "bluesky"))).authors;
      return parseBlueskyHits(this.json(await this.get(this.lanes.bluesky, blueskySearchUrl(q, ref.from, ref.to)), "bluesky"));
    }
    if (source === "hn") {
      const terms = hnTerms(keywords);
      if (terms.length === 0) throw nothing("hn: no keyword to search");
      let total = 0;
      for (const term of terms) total += parseHnHits(this.json(await this.get(this.lanes.hn, hnSearchUrl(term, ref.from, ref.to)), "hn"));
      return total;
    }
    if (source === "gdelt") {
      const q = gdeltQuery(keywords);
      if (q === null) throw nothing("gdelt: no keyword to search");
      const res = await this.get(this.lanes.gdelt, gdeltTimelineUrl(q, ref.from, ref.to));
      if (res.status >= 400) throw new Error(`gdelt: HTTP ${res.status}`);
      return parseTimeline(res.body, ref.to);
    }
    if (source === "wikipedia") {
      const url = wikipediaViewsUrl(ref.article ?? "", utcDay(ref.from), ref.project ?? WIKIPEDIA_PROJECT);
      const res = await this.get(this.lanes.wikipedia, url, { "user-agent": WIKIMEDIA_USER_AGENT });
      // A finished day with no row: the article had no views, or does not exist under that title.
      if (res.status === 404) return 0;
      return parseWikipediaViews(this.json(res, "wikipedia"));
    }
    return this.countLunarcrush(ref, recount);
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
   *
   * Every answer is logged with the time, the key's fingerprint, the value and the hour-by-hour
   * counts, so two signers that count one window differently can be told apart afterwards.
   */
  private async countLunarcrush(ref: ReadingRef, recount: boolean): Promise<number> {
    if (!this.hasLunarcrush) throw new CountFailure("lunarcrush: this signer has no key", "no-key", { called: false, permanent: true });
    if (!ref.topic) throw new CountFailure("lunarcrush: no topic", "no-terms", { called: false, permanent: true });
    if (this.clock() < this.lunarcrushPausedUntil) throw new CountFailure(this.lunarcrushPause, "paused", { called: false, retryAtMs: this.lunarcrushPausedUntil });
    const tried = new Set<LunarKey>();
    const refusedPlan: LunarKey[] = [];
    let called = false;
    for (;;) {
      const now = this.clock();
      const usable = this.lunarcrushKeys.filter((k) => k.outUntil <= now && !tried.has(k));
      if (usable.length === 0) {
        if (refusedPlan.length > 0) throw new CountFailure("lunarcrush: the topic needs a paid plan", "paid-plan", { called, permanent: true });
        const back = Math.min(...this.lunarcrushKeys.map((k) => k.outUntil));
        throw new CountFailure("lunarcrush: every key is out", "keys-out", { called, retryAtMs: Number.isFinite(back) && back > now ? back : now + 3_600_000 });
      }
      const k = usable.reduce((best, x) => ((x.remaining ?? Number.POSITIVE_INFINITY) > (best.remaining ?? Number.POSITIVE_INFINITY) ? x : best));
      tried.add(k);
      const at = new Date(this.clock()).toISOString();
      let res: { status: number; body: string; headers: Headers };
      try {
        res = await this.get(this.lanes.lunarcrush, lunarcrushSeriesUrl(ref.topic, ref.from, ref.to, this.o.lunarcrushApi ?? LUNARCRUSH_API), { authorization: `Bearer ${k.key}` });
      } catch (e) {
        // A resting lane sent nothing; anything else was a request.
        if (e instanceof Resting) throw called ? new CountFailure(e.message, "resting", { called: true, retryAtMs: e.o.retryAtMs }) : e;
        k.calls++;
        this.log({ source: "lunarcrush", at, key: k.fp, topic: ref.topic, from: ref.from, to: ref.to, recount, error: (e as Error).message.slice(0, 160) }, "lunarcrush count failed");
        throw e;
      }
      k.calls++;
      called = true;
      this.changes++;
      const remaining = Number(res.headers.get("x-rate-limit-day-remaining"));
      const reset = Number(res.headers.get("x-rate-limit-day-reset"));
      if (res.headers.has("x-rate-limit-day-remaining") && Number.isFinite(remaining)) k.remaining = remaining;
      if (Number.isFinite(reset) && reset > 0) k.resetAt = reset * 1000;
      if (res.status === 401 || res.status === 403 || res.status === 402) {
        this.log({ source: "lunarcrush", at, key: k.fp, topic: ref.topic, from: ref.from, to: ref.to, recount, status: res.status, remaining: k.remaining }, "lunarcrush count refused");
      }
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
      let json: unknown;
      try {
        json = this.json(res, "lunarcrush");
      } catch (e) {
        this.log({ source: "lunarcrush", at, key: k.fp, topic: ref.topic, from: ref.from, to: ref.to, recount, status: res.status, error: (e as Error).message }, "lunarcrush count failed");
        throw e;
      }
      const hours = lunarcrushHours(json, ref.from, ref.to);
      try {
        const value = parseLunarcrushSeries(json, ref.topic, ref.from, ref.to);
        k.ok++;
        this.log({ source: "lunarcrush", at, key: k.fp, topic: ref.topic, answered: hours.answered, from: ref.from, to: ref.to, value, absent: hours.absent, hours: hours.hours, remaining: k.remaining, recount }, "lunarcrush count");
        return value;
      } catch (e) {
        this.log({ source: "lunarcrush", at, key: k.fp, topic: ref.topic, answered: hours.answered, from: ref.from, to: ref.to, error: (e as Error).message, absent: hours.absent, hours: hours.hours, remaining: k.remaining, recount }, "lunarcrush count failed");
        if (e instanceof LunarcrushNoReading && /asked for|answered for/.test(e.message)) throw new CountFailure(e.message, "other-topic", { called: true, permanent: true });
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
   * What a host saves across restarts: the counts whose readings can still count (newest first, at most
   * MAX_SAVED_ENTRIES), each lane's rest, and the LunarCrush keys' state by fingerprint (never a key).
   */
  snapshot(): VerifierSnapshot {
    const now = this.clock();
    const counts = [...this.cache.entries()].filter(([, c]) => c.life > now).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_SAVED_ENTRIES);
    const lanes: VerifierSnapshot["lanes"] = {};
    for (const s of COUNTED) if (this.lanes[s].restUntil > now) lanes[s] = { restUntil: this.lanes[s].restUntil, restMs: this.lanes[s].restMs };
    return {
      v: 1,
      savedAt: now,
      counts,
      lanes,
      lunarcrush: { pausedUntil: this.lunarcrushPausedUntil, pause: this.lunarcrushPause, keys: this.lunarcrushKeys.map((k) => ({ fp: k.fp, remaining: k.remaining, resetAt: k.resetAt, outUntil: k.outUntil, outReason: k.outReason })) },
    };
  }

  /**
   * Takes back what `snapshot` saved; anything malformed is left out (a snapshot that is not one
   * restores nothing). Keys are matched by fingerprint, so a key no longer configured is ignored.
   * Returns how many counts were restored.
   */
  restore(raw: unknown): number {
    const s = raw as Partial<VerifierSnapshot> | null;
    if (!s || typeof s !== "object" || s.v !== 1 || !Array.isArray(s.counts)) return 0;
    const now = this.clock();
    let n = 0;
    // Saved newest first; taken back oldest first, so the cache drops the oldest first when it is full.
    for (const pair of s.counts.slice(0, MAX_SAVED_ENTRIES).reverse()) {
      if (!Array.isArray(pair) || typeof pair[0] !== "string" || pair[0].length > 1_000) continue;
      const c = cachedFrom(pair[1]);
      if (!c || c.life <= now || this.cache.has(pair[0])) continue;
      // Nothing restored stands longer than its reading can count, nor claims a future count.
      if (c.at > now + 60_000) continue;
      this.cache.set(pair[0], c);
      n++;
    }
    for (const src of COUNTED) {
      const l = s.lanes?.[src];
      if (l && finite(l.restUntil) && finite(l.restMs) && l.restUntil > now) {
        this.lanes[src].restUntil = Math.min(l.restUntil, now + 3_600_000);
        this.lanes[src].restMs = Math.min(Math.max(l.restMs, 1_000), 3_600_000);
      }
    }
    const lc = s.lunarcrush;
    if (lc && typeof lc === "object") {
      if (finite(lc.pausedUntil) && lc.pausedUntil > now && typeof lc.pause === "string") {
        this.lunarcrushPausedUntil = lc.pausedUntil;
        this.lunarcrushPause = lc.pause.slice(0, 200);
      }
      for (const saved of Array.isArray(lc.keys) ? lc.keys : []) {
        const k = this.lunarcrushKeys.find((x) => x.fp === saved?.fp);
        if (!k || !finiteOrNull(saved.remaining) || !finiteOrNull(saved.resetAt) || !finite(saved.outUntil)) continue;
        k.remaining = saved.remaining;
        k.resetAt = saved.resetAt;
        if (saved.outUntil > now) {
          k.outUntil = saved.outUntil;
          k.outReason = typeof saved.outReason === "string" ? saved.outReason.slice(0, 200) : "";
        }
      }
    }
    return n;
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
  /** Waits for `jobs` until `deadlineMs` at most (unix ms); what is not back by then keeps going. */
  private async until(jobs: Array<Promise<unknown>>, deadlineMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadlineMs - this.clock()));
    });
    await Promise.race([Promise.all(jobs), deadline]);
    clearTimeout(timer);
  }

  async check(item: ItemCheck, method: Method, deadlineMs: number, nowSec = Math.floor(this.clock() / 1000)): Promise<Verdict> {
    const verdict: Verdict = { reason: null, counted: {}, unverified: {}, unverifiedShare: 0, ownPoints: null };
    const claimed = measure(item.readings, item.crypto, item.observedAt, item.listedAt, method);
    if (claimed.points === null) return { ...verdict, reason: "fewer live sources than the method needs" };
    const jobs: Array<{ source: SourceName; ref: ReadingRef; job: Promise<Outcome> }> = [];
    for (const source of ["lunarcrush", "gdelt", "wikipedia", "bluesky", "hn", "nansen"] as const) {
      const r = item.readings[source] as Reading | null | undefined;
      if (!r || (source === "nansen" && !item.crypto)) continue;
      // Only readings that can count at this time matter: one out of the blend (a source at weight 0,
      // or a reading that had left its window before readings were held) is out of the index anyway.
      if (!readingCounts(source, r, item.observedAt, method)) continue;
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
      jobs.push({ source, ref, job: this.count(source, ref) });
    }
    const settled = new Map<SourceName, Outcome>();
    await this.until(jobs.map(async (j) => settled.set(j.source, await j.job)), deadlineMs);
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
    const shareOf = (sources: string[]) => sources.reduce((a, s) => a + (claimed.shares[s as SourceName] ?? 0), 0);
    verdict.unverifiedShare = shareOf(Object.keys(verdict.unverified));
    if (verdict.unverifiedShare > MAX_UNVERIFIED_SHARE + 1e-9) {
      // Refused only for counts still under way: once they are back this signer may well sign.
      const settledShare = shareOf(Object.keys(verdict.unverified).filter((s) => verdict.unverified[s as SourceName] !== "still counting"));
      const counting = settledShare <= MAX_UNVERIFIED_SHARE + 1e-9;
      const named = Object.entries(verdict.unverified).map(([s, why]) => (why === "still counting" ? `${s} still counting` : s));
      return { ...verdict, counting, reason: `sources this signer could not count carry ${Math.round(verdict.unverifiedShare * 100)}% of the index (${named.join(", ")})` };
    }
    let mine = measure(own, item.crypto, item.observedAt, item.listedAt, method);
    const off = (points: number | null) => points === null || Math.abs(points - item.points) > INDEX_TOLERANCE_POINTS + 1e-9;
    if (off(mine.points)) {
      // A count that would refuse the item, taken a while ago, is counted once more, so one count that is
      // off (2026-12-04: 833 where the collector had 1,800 and every key later 2,086, cause unknown) cannot
      // refuse a trend until its next reading. The item is decided on the new count; a recount not back
      // by the deadline leaves the refusal on the old one (never "unverified").
      const again = jobs.filter((j) => verdict.counted[j.source] !== undefined && verdict.counted[j.source] !== (item.readings[j.source] as Reading).value && this.mayRecount(j.source as CountedSource, j.ref));
      if (again.length > 0) {
        const recounts = again.map((j) => ({ source: j.source, job: this.recount(j.source as CountedSource, j.ref) }));
        const fresh = new Map<SourceName, Outcome>();
        await this.until(recounts.map(async (r) => fresh.set(r.source, await r.job)), deadlineMs);
        verdict.recounted = again.map((j) => j.source);
        if (fresh.size === recounts.length) {
          for (const [source, o] of fresh) {
            if (o.kind !== "value") continue;
            verdict.counted[source] = o.value;
            own[source] = { ...(item.readings[source] as Reading), value: o.value };
          }
          mine = measure(own, item.crypto, item.observedAt, item.listedAt, method);
        }
      }
    }
    verdict.ownPoints = mine.points;
    if (off(mine.points)) {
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
 * `counting` lists the refused items (a listing is item 0) refused only while this signer's own counts
 * are still under way, so the coordinator need not ask another signer in its place.
 */
export async function verifyProposal(
  p: Proposal,
  chain: RegistryView,
  verifier: Verifier,
  listingOf: (number: number) => Promise<ListedTrend>,
  method: Method,
  deadlineMs: number,
): Promise<{ reason: string | null; verdicts: Verdict[]; counting: number[] }> {
  const counting = (verdicts: Verdict[]) => verdicts.flatMap((v, i) => (v.reason && v.counting ? [i] : []));
  if (p.kind === "listing") {
    const l = parseListing(Buffer.from(p.bytes, "base64"));
    const terms = await verifier.terms({ identifier: l.identifier, asset: l.asset, reviewRequestHash: l.reviewRequestHash, reviewResponseHash: l.reviewResponseHash });
    // The listing's observation time becomes the slot's `created_at`: the new trend's listing time.
    const v = await verifier.check({ readings: p.readings, crypto: assetClassOf(l.identifier) === "crypto", observedAt: l.observedAt, listedAt: l.observedAt, points: unitsToPoints(l.index), terms }, method, deadlineMs);
    return { reason: v.reason, verdicts: [v], counting: counting([v]) };
  }
  const r = parseReport(Buffer.from(p.bytes, "base64"));
  const verdicts = await Promise.all(
    r.updates.map(async (u, i): Promise<Verdict> => {
      const item = p.items[i]!;
      const live = chain.trends.find((t) => t.slot === u.slot && t.number === u.number)!;
      // The scale comes from this signer's own registry read, never from the proposal.
      const listedAt = listedAtOf(chain, u.slot, u.number);
      if (listedAt === null) return { reason: `no listing time for trend ${u.number} in slot ${u.slot}`, counted: {}, unverified: {}, unverifiedShare: 0, ownPoints: null };
      const terms = await verifier.terms(await listingOf(live.number));
      return verifier.check({ readings: item.readings, crypto: assetClassOf(live.id) === "crypto", observedAt: r.observedAt, listedAt, points: unitsToPoints(u.index), terms }, method, deadlineMs);
    }),
  );
  const refused = verdicts.flatMap((v, i) => (v.reason ? [`update ${i}: ${v.reason}`] : []));
  return { reason: refused.length ? refused.join("; ") : null, verdicts, counting: counting(verdicts) };
}
