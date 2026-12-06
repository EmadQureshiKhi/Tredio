import { ATTENTION_SOURCES, blueskyCountsAuthors, type BoundTerms, boundTerms, gdeltQuery, LUNARCRUSH_LAG_SEC, lunarcrushTopicOf, METHOD, readingCounts, readRef, refBinding, type ReviewBodies, termsToMeasure } from "@tredio/sdk";
import type { ChainReader } from "./chain";
import { assetClassOf, baseOf, CRYPTO, defaultKeywords, defaultName, tickerOf } from "./identifiers";
import type { Log } from "./log";
import { type Bluesky, blueskyQuery } from "./sources/bluesky";
import type { Gdelt } from "./sources/gdelt";
import { type HackerNews, hnTerms } from "./sources/hackernews";
import type { Nansen } from "./sources/nansen";
import { type Lunarcrush, LunarcrushLocked, LunarcrushNoReading, LunarcrushResting } from "./sources/lunarcrush";
import { PacedError } from "./sources/pacer";
import { lastCompleteDay, type Wikipedia } from "./sources/wikipedia";
import { rankQueue, READING_MAX_AGE_SEC } from "./queue";
import { pickRotation, type RotationRules } from "./rotation";
import type { Reading, SourceName, Store } from "./store";

/**
 * The measurement collector. API budgets cannot answer the oracle on every run (LunarCrush's
 * daily calls, Nansen 10 credits a day, GDELT one request per 5 seconds),
 * and the keyless ones (Bluesky, Hacker News, Wikipedia) ask clients to keep a polite pace, so this
 * loop measures every tracked trend at a pace each source sustains and keeps the latest reading per
 * source; the oracle reads them all in one call and applies the index method.
 *
 * Tracked trends are the registry's live trends plus approved candidates waiting to be listed,
 * including topics back in the queue after their trend retired stale. Each is measured with the
 * terms its listing binds (the SDK's terms.ts): a reviewed trend with its AI review's keywords and
 * article, any other with the spellings of its identifier among its keywords. Every reading records
 * those terms and its exact window (`ref`), so each oracle signer can count it again.
 * Each source refreshes the stalest readings first, and the sources run side by side, so a slow
 * one (GDELT spaces its requests 6 to 10 seconds apart) never delays the others. LunarCrush spends
 * its daily calls on live trends that wait for a second source first, then the other live trends,
 * then candidates, and keeps a reserve for the signers' own counts and the radar.
 */

/** Time the oracle needs to update a trend again after a rotation is called off, before the registry would retire it. */
const RESUME_MARGIN_SEC = 15 * 60;

export interface CollectorConfig {
  /** Rotation (see rotation.ts); absent, nothing rotates. */
  rotation?: RotationRules & {
    /** A rotation still live after this long is called off; longer than `staleWindowSec`, after which the registry can retire the trend. */
    timeoutSec: number;
    /** A new trend must take the slot within this long, or the rotation is called off and the trend stays. */
    listGraceSec: number;
    /** The registry's `staleRetireWindow`: a rotation is called off only while the oracle can still update the trend in time. */
    staleWindowSec: number;
    /** After a rotation is called off, the next one waits this long. */
    cooldownSec: number;
    /** Net smart-money inflow a crypto candidate needs, as the oracle requires. */
    confirmNetflowUsd: number;
  };
  /** How often a live trend's LunarCrush reading is renewed (each costs one call, and one per signer that counts it again). */
  lunarcrushRefreshSec: number;
  /** Candidates' LunarCrush refresh; defaults to twice lunarcrushRefreshSec. */
  lunarcrushCandidateRefreshSec?: number;
  /**
   * LunarCrush readings per tick. Each costs one call here and one at each signer host that counts
   * it again, so the collector's reserve must cover the hosts' counts of a full tick above the
   * point where they stop (LUNARCRUSH_RESERVE >= the signers' LUNARCRUSH_MIN_REMAINING + hosts * this):
   * every reading the collector takes, the signers can still count.
   */
  maxLunarcrushPerTick?: number;
  gdeltRefreshSec: number;
  /** Whether GDELT is read at all (default: only while the method weighs it; it is at weight 0 since readings are held). */
  collectGdelt?: boolean;
  nansenRefreshSec: number;
  wikipediaRefreshSec: number;
  /** Candidates' GDELT refresh; live trends use gdeltRefreshSec. Defaults to gdeltRefreshSec. */
  gdeltCandidateRefreshSec?: number;
  /** GDELT requests per tick (6 to 10 s apart), live trends first. */
  maxGdeltPerTick: number;
  /** No GDELT request starts this long after the tick's first one (ms), so a slow GDELT never stretches a tick. */
  gdeltTickBudgetMs?: number;
  /** Wikimedia requests per tick, inside Wikimedia's per-minute limit. */
  maxWikipediaPerTick: number;
  /** Bluesky searches: refresh per trend and requests per tick (one per trend, a second apart). */
  blueskyRefreshSec?: number;
  maxBlueskyPerTick?: number;
  /** Bluesky searches a tick spends at most (BLUESKY_SEARCHES_PER_TICK). */
  blueskySearchesPerTick?: number;
  /** Hacker News: refresh per trend and trends per tick (up to three requests each). */
  hnRefreshSec?: number;
  maxHnPerTick?: number;
}

export const DEFAULT_BLUESKY_REFRESH_SEC = 1_800;
export const DEFAULT_LUNARCRUSH_PER_TICK = 8;
/**
 * A live trend with no report for this long, while another trend had one within
 * LUNARCRUSH_STALL_OTHERS_SEC, has its LunarCrush window read again at once: LunarCrush sometimes files
 * an older post under a topic late, after which signers count the reading's window differently and
 * refuse it until the next reading. A fresh window, which the signers count at the same time, ends that.
 */
export const LUNARCRUSH_STALL_SEC = 1_200;
export const LUNARCRUSH_STALL_OTHERS_SEC = 300;
/** A stalled trend's LunarCrush window is read again at most this often. */
export const LUNARCRUSH_STALL_RETRY_SEC = 3 * 3_600;
export const DEFAULT_GDELT_TICK_BUDGET_MS = 40_000;
/**
 * After an empty GDELT answer, a trend whose last reading still counts is asked again this soon (or
 * at its refresh, when that is shorter): a refresh of hours would otherwise let the reading expire
 * before the next try. A trend with no reading in use waits its refresh.
 */
export const GDELT_EMPTY_RETRY_SEC = 3_600;
export const DEFAULT_HN_REFRESH_SEC = 3_600;

export const MENTIONS_WINDOW_SEC = 86_400;

/** What a keyword reading counted: its keywords and its exact window, which ends at the reading's time. */
export const windowRef = (keywords: readonly string[], to: number) => ({ keywords: [...keywords], from: to - MENTIONS_WINDOW_SEC, to });
/**
 * How often a trend whose Wikipedia reading is not of the newest finished day asks whether Wikimedia
 * has published that day: every reading is taken within minutes of its publication, so nobody who
 * reads Wikimedia first knows a reading hours before the index takes it (review of 2026-12-06: the
 * day was taken up to six hours late, median three and a half). A finished day's views do not change.
 */
export const WIKIPEDIA_POLL_SEC = 300;
/** Bluesky searches a collector tick spends at most (an author count takes 1 to 200); a tick always counts at least one trend. */
export const BLUESKY_SEARCHES_PER_TICK = 60;

export interface Tracked {
  /** Base identifier (`topic:x`, never `topic:x.2`); measurements are keyed by it. */
  identifier: string;
  displayName: string;
  assetClass: number;
  keywords: string[];
  article: string | null;
  /** The LunarCrush topic its listing binds (the SDK's lunarcrushTopicOf), or null. */
  lunarcrushTopic: string | null;
  ticker: string | null;
  live: boolean;
  /** When the oracle last reported it (unix seconds), for a live trend; null for a candidate. */
  updatedAt: number | null;
  /** The terms its listing binds (or, for a candidate, the listing it will make): what the signers check each reading against. */
  terms: BoundTerms;
}

/**
 * The readings a signer would take for a trend: each names terms the trend's listing binds. A reading
 * measured with terms the trend no longer binds, or one that names none (Nansen aside, which no
 * signer counts again), is left out, so it can neither make a candidate look ready nor ride in a
 * listing or report every signer would refuse. (On 2026-12-04 a Wikipedia reading of an article
 * crypto:eth's terms no longer named kept its listing refused every round.) A review the collector
 * could not read leaves the readings to the signers, who leave them unverified.
 */
export function boundReadings(readings: Partial<Record<SourceName, Reading>> | undefined, terms: BoundTerms): Partial<Record<SourceName, Reading>> {
  const out: Partial<Record<SourceName, Reading>> = {};
  for (const [source, r] of Object.entries(readings ?? {}) as Array<[SourceName, Reading | undefined]>) {
    if (!r) continue;
    if (source === "nansen") {
      out[source] = r;
      continue;
    }
    const raw = r.ref ?? null;
    // Wikipedia records its article, project and day; the others record their window and terms.
    const ref = source === "wikipedia" ? (raw && typeof raw.article === "string" ? { article: raw.article, project: typeof raw.project === "string" ? raw.project : undefined } : null) : readRef(raw);
    if (!ref || refBinding(source, ref, terms) === "unbound") continue;
    out[source] = r;
  }
  return out;
}

export interface CollectorReport {
  tracked: number;
  measured: Partial<Record<SourceName, number>>;
  failed: Partial<Record<SourceName, number>>;
  listed: string[];
  /** Topics whose trend the oracle let go stale: back in the queue, to be listed again. */
  requeued: string[];
  /** Topics whose trend faded: out of the queue for good. */
  retired: string[];
  /** The rotation this tick started, finished or is waiting on, if any. */
  rotation: string | null;
  notes: string[];
}

/** A LunarCrush refusal in words for a trend's page. */
function missingNote(e: LunarcrushLocked | LunarcrushNoReading): string {
  if (e instanceof LunarcrushLocked) return "LunarCrush keeps this topic for paid plans";
  if (e.reason.startsWith("asked for")) return "LunarCrush files this name under another topic";
  return "LunarCrush has no hourly data for it yet";
}

export class Collector {
  /** When GDELT last answered a trend with no timeline: retried at the refresh pace (sooner while a reading is in use, GDELT_EMPTY_RETRY_SEC), not every tick. */
  private readonly gdeltEmptyAt = new Map<string, number>();
  /** AI reviews by response hash: they never change once stored. */
  private readonly reviews = new Map<string, ReviewBodies>();
  /** Why LunarCrush gave a trend no reading on its last try (an alias, no data, a paid topic), by base identifier; cleared by a reading. */
  private readonly lunarcrushMissing = new Map<string, string>();
  /** When a stalled live trend's LunarCrush window was last read again (unix seconds), by base identifier. */
  private readonly lunarcrushStallReadAt = new Map<string, number>();
  /** When each trend last asked Wikimedia for a day it had not published yet (unix seconds). */
  private readonly wikipediaTriedAt = new Map<string, number>();
  constructor(
    private readonly store: Store,
    private readonly chain: ChainReader,
    private readonly sources: {
      lunarcrush?: Lunarcrush | null;
      gdelt: Gdelt;
      nansen: Nansen | null;
      wikipedia: Wikipedia;
      bluesky?: Bluesky | null;
      hn?: HackerNews | null;
    },
    private readonly cfg: CollectorConfig,
    private readonly log: Log,
  ) {}

  /** The stored AI review behind a listing's hashes, null when it recorded none, "unavailable" when it is not in the store. */
  private async reviewOf(requestHash: string | null, responseHash: string | null): Promise<ReviewBodies | null | "unavailable"> {
    if (!requestHash || !responseHash) return null;
    const hit = this.reviews.get(responseHash);
    if (hit) return hit;
    const r = await this.store.review(responseHash);
    if (!r) return "unavailable";
    const bodies = { request: r.request, response: r.response };
    this.reviews.set(responseHash, bodies);
    return bodies;
  }

  /**
   * The keywords and article a trend is measured with: the ones its listing (or, for a candidate,
   * the listing it will make) binds, so every signer accepts the query. A reviewed trend whose
   * review is missing from the store is measured with nothing a signer could check.
   */
  private async bound(identifier: string, asset: string | null, requestHash: string | null, responseHash: string | null, given: { keywords: string[]; article: string | null }) {
    const terms = boundTerms({ identifier, asset, reviewRequestHash: requestHash, reviewResponseHash: responseHash }, await this.reviewOf(requestHash, responseHash));
    const m = termsToMeasure(terms, given);
    return { keywords: m.keywords ?? [], article: m.article, lunarcrushTopic: lunarcrushTopicOf(terms), terms };
  }

  /** The latest readings of `identifiers` (base identifiers) a signer would take (boundReadings); an identifier it does not track keeps all of its own. */
  async latestBound(identifiers: readonly string[], tracked?: readonly Tracked[]): Promise<Map<string, Partial<Record<SourceName, Reading>>>> {
    const [latest, list] = await Promise.all([this.store.latest([...new Set(identifiers)]), tracked ?? this.tracked()]);
    const terms = new Map(list.map((t) => [t.identifier, t.terms]));
    return new Map([...latest].map(([id, r]) => [id, terms.has(id) ? boundReadings(r, terms.get(id)!) : r]));
  }

  /** Why a source has no reading for a trend (base identifier), in words for its page: only LunarCrush's lasting refusals. */
  unmeasured(identifier: string): Partial<Record<SourceName, string>> {
    const lunarcrush = this.lunarcrushMissing.get(identifier);
    return lunarcrush ? { lunarcrush } : {};
  }

  /** Live trends and approved candidates, with what the sources need to measure them. */
  async tracked(): Promise<Tracked[]> {
    const [trends, meta, approved] = await Promise.all([this.chain.trends(), this.store.trendMeta(), this.store.candidates("approved", 500)]);
    const out = new Map<string, Tracked>();
    for (const t of trends) {
      if (t.status === "Retired" || t.status === "None") continue;
      const base = baseOf(t.identifier);
      const m = meta.get(t.identifier) ?? meta.get(base);
      const terms = await this.bound(base, t.asset, t.reviewRequestHash, t.reviewResponseHash, { keywords: m?.keywords.length ? m.keywords : defaultKeywords(base), article: m?.article ?? null });
      out.set(base, {
        identifier: base,
        displayName: m?.displayName ?? defaultName(base),
        assetClass: t.assetClass,
        keywords: terms.keywords,
        article: terms.article,
        lunarcrushTopic: terms.lunarcrushTopic,
        ticker: m?.ticker ?? tickerOf(base),
        live: true,
        updatedAt: t.updatedAt,
        terms: terms.terms,
      });
    }
    for (const c of approved) {
      if (out.has(c.identifier)) continue;
      const terms = await this.bound(c.identifier, c.ticker, c.reviewRequestHash, c.reviewResponseHash, { keywords: c.keywords, article: c.article });
      out.set(c.identifier, {
        identifier: c.identifier,
        displayName: c.displayName,
        assetClass: c.assetClass,
        keywords: terms.keywords,
        article: terms.article,
        lunarcrushTopic: terms.lunarcrushTopic,
        ticker: c.ticker,
        live: false,
        updatedAt: null,
        terms: terms.terms,
      });
    }
    return [...out.values()];
  }

  /** Marks approved candidates live once the oracle listed them, carrying their metadata over. */
  async syncListings(): Promise<string[]> {
    const [trends, approved] = await Promise.all([this.chain.trends(), this.store.candidates("approved", 500)]);
    const listed: string[] = [];
    for (const c of approved) {
      const t = trends.find((x) => baseOf(x.identifier) === c.identifier && x.status !== "Retired" && x.createdAt * 1000 >= c.createdAt.getTime() - 60_000);
      if (!t) continue;
      await this.store.markLive(c, t.identifier, t.id);
      listed.push(t.identifier);
      this.log.info({ identifier: t.identifier }, "candidate listed");
    }
    return listed;
  }

  /**
   * Moves live candidates on once every listing of their topic has retired. A trend retired at
   * least `staleRetireWindow` after its last update was retired because the oracle stopped
   * updating it (an outage), which says nothing about the topic: its candidate goes back to the
   * queue, and the oracle lists it again as `<base>.<n>` if it still draws attention. A trend
   * retired sooner faded (it cooled below the attention floor and stayed there): its candidate
   * retires too.
   */
  async syncRetirements(): Promise<{ requeued: string[]; retired: string[] }> {
    const [trends, live] = await Promise.all([this.chain.trends(), this.store.candidates("live", 500)]);
    const out = { requeued: [] as string[], retired: [] as string[] };
    if (live.length === 0) return out;
    const staleWindow = await this.chain.staleRetireWindow();
    // A trend rotated out went stale on purpose: its topic made room, so it retires too.
    const rotated = this.cfg.rotation ? await this.store.rotatedIdentifiers() : new Set<string>();
    for (const c of live) {
      const listings = trends.filter((t) => baseOf(t.identifier) === c.identifier);
      if (listings.length === 0 || listings.some((t) => t.status !== "Retired")) continue;
      const last = listings.reduce((a, b) => (b.createdAt > a.createdAt || (b.createdAt === a.createdAt && b.identifier > a.identifier) ? b : a));
      const stale = last.statusSince - last.updatedAt >= staleWindow && !rotated.has(last.identifier);
      if (!(await this.store.unlist(c.id, stale ? "approved" : "retired"))) continue;
      out[stale ? "requeued" : "retired"].push(c.identifier);
      this.log.info({ identifier: c.identifier, trend: last.identifier, stale }, stale ? "trend retired stale; candidate back in the queue" : "trend faded; candidate retired");
    }
    return out;
  }

  /**
   * One rotation step: finishes the running rotation once its trend retired, else starts one when
   * `pickRotation` finds a faded trend and a stronger candidate. The board never shrinks for a
   * rotation: if no new trend has taken the slot within `listGraceSec` (the oracle lists a
   * candidate only at its minimum index, and crypto only with smart-money inflow), the rotation is
   * called off while the oracle can still update the trend before the registry retires it, and the
   * next one waits `cooldownSec`. Returns what it did or is waiting on, for the report.
   */
  async rotate(nowSec = Math.floor(Date.now() / 1000)): Promise<string | null> {
    const rules = this.cfg.rotation;
    if (!rules) return null;
    const [active, trends] = await Promise.all([this.store.activeRotation(), this.chain.trends()]);
    if (active) {
      const t = trends.find((x) => x.identifier === active.identifier);
      if (!t || t.status === "Retired" || t.status === "None") {
        await this.store.finishRotation(active.id, "done");
        this.log.info({ identifier: active.identifier, replacement: active.replacement }, "rotation finished: trend retired");
        return `rotated out ${active.identifier}`;
      }
      const elapsed = nowSec - Math.floor(active.startedAt.getTime() / 1000);
      const holding = trends.filter((x) => (x.status === "Active" || x.status === "Cooling") && x.identifier !== active.identifier).length;
      if (holding < rules.maxLive && elapsed >= rules.listGraceSec && nowSec - t.updatedAt < rules.staleWindowSec - RESUME_MARGIN_SEC) {
        await this.store.finishRotation(active.id, "cancelled", "no new trend took its slot");
        this.log.warn({ identifier: active.identifier, holding }, "rotation called off: no new trend took its slot");
        return `rotation of ${active.identifier} called off: no new trend took its slot`;
      }
      if (elapsed > rules.timeoutSec) {
        await this.store.finishRotation(active.id, "cancelled", "timed out");
        this.log.warn({ identifier: active.identifier }, "rotation called off: the trend did not retire in time");
        return `rotation of ${active.identifier} timed out`;
      }
      return `rotating out ${active.identifier}`;
    }
    const live = trends.filter((t) => t.status === "Active" || t.status === "Cooling");
    if (live.length < rules.maxLive) return null;
    const [last] = await this.store.rotations(1);
    if (last?.status === "cancelled" && last.finishedAt && nowSec - Math.floor(last.finishedAt.getTime() / 1000) < rules.cooldownSec) return null;
    const [approved, pins] = await Promise.all([this.store.candidates("approved", 500), this.store.pins()]);
    if (approved.length === 0) return null;
    const latest = await this.latestBound([...approved.map((c) => c.identifier), ...live.map((t) => baseOf(t.identifier))]);
    const ready = rankQueue(approved, latest, { nowSec, confirmNetflowUsd: rules.confirmNetflowUsd, tradable: new Set(), pinned: pins });
    const pick = pickRotation(trends, ready, latest, pins, rules, nowSec);
    if (!pick) return null;
    const started = await this.store.startRotation({
      identifier: pick.trend.identifier,
      base: baseOf(pick.trend.identifier),
      trendId: pick.trend.id,
      replacement: pick.replacement.identifier,
      reason: pick.reason,
    });
    if (!started) return null;
    this.log.info({ identifier: pick.trend.identifier, replacement: pick.replacement.identifier, reason: pick.reason }, "rotation started");
    return `rotating out ${pick.trend.identifier} for ${pick.replacement.identifier}`;
  }

  async tick(nowMs = Date.now()): Promise<CollectorReport> {
    // Retirements first, so a topic back in the queue is tracked, and measured, from this tick on.
    const { requeued, retired } = await this.syncRetirements();
    const listed = await this.syncListings();
    const rotation = await this.rotate(Math.floor(nowMs / 1000)).catch((e: Error) => {
      this.log.warn({ error: e.message.slice(0, 200) }, "rotation step failed");
      return null;
    });
    const tracked = await this.tracked();
    const latest = await this.store.latest(tracked.map((t) => t.identifier));
    const report: CollectorReport = { tracked: tracked.length, measured: {}, failed: {}, listed, requeued, retired, rotation, notes: [] };
    const now = new Date(nowMs);
    const age = (t: Tracked, s: SourceName) => {
      const r: Reading | undefined = latest.get(t.identifier)?.[s];
      return r ? nowMs / 1000 - r.observedAt : Number.POSITIVE_INFINITY;
    };
    // A trend GDELT just answered with no timeline waits before it is asked again: an hour while its
    // last reading still counts, so it is renewed before it expires, its refresh otherwise.
    const retryDue = (t: Tracked, s: SourceName, refreshSec: number) => {
      const tried = s === "gdelt" ? this.gdeltEmptyAt.get(t.identifier) : undefined;
      if (tried === undefined) return true;
      const wait = age(t, s) < READING_MAX_AGE_SEC.gdelt ? Math.min(refreshSec, GDELT_EMPTY_RETRY_SEC) : refreshSec;
      return nowMs / 1000 - tried >= wait;
    };
    const stalest = (s: SourceName, refreshSec: number, eligible: (t: Tracked) => boolean) =>
      tracked.filter((t) => eligible(t) && age(t, s) >= refreshSec && retryDue(t, s, refreshSec)).sort((a, b) => age(b, s) - age(a, s));
    const ok = (s: SourceName) => (report.measured[s] = (report.measured[s] ?? 0) + 1);
    const fail = (s: SourceName, t: Tracked | null, e: unknown) => {
      report.failed[s] = (report.failed[s] ?? 0) + 1;
      this.log.warn({ source: s, identifier: t?.identifier, error: e instanceof Error ? e.message.slice(0, 200) : String(e) }, "measurement failed");
    };

    // LunarCrush: distinct creators over the 24 whole hours that ended at least two hours ago.
    const lunarcrushSection = async () => {
      const lc = this.sources.lunarcrush;
      if (!lc || tracked.length === 0) return;
      if (!lc.available) {
        report.notes.push(`lunarcrush: ${lc.status().resting?.reason ?? "resting"}`);
        return;
      }
      const nowSec = Math.floor(nowMs / 1000);
      const to = Math.floor((nowSec - LUNARCRUSH_LAG_SEC) / 3_600) * 3_600;
      const liveRefresh = this.cfg.lunarcrushRefreshSec;
      const waitingRefresh = this.cfg.lunarcrushCandidateRefreshSec ?? 2 * liveRefresh;
      // Other attention sources a trend has in use: a live trend with fewer than the method needs
      // waits for a second source, so LunarCrush serves it first.
      const others = (t: Tracked) => ATTENTION_SOURCES.filter((s) => s !== "lunarcrush" && METHOD[s].weight > 0 && age(t, s) <= READING_MAX_AGE_SEC[s]).length;
      // A reading's age runs from its window's end, which is at least the lag behind the tick.
      const due = (t: Tracked, refreshSec: number) => t.lunarcrushTopic !== null && !lc.skips(t.lunarcrushTopic) && age(t, "lunarcrush") >= refreshSec + LUNARCRUSH_LAG_SEC;
      // A live trend the oracle stopped reporting while it reports the others, whose reading has a newer window to read
      // (a trend with no reading yet is simply due).
      const newestReport = Math.max(0, ...tracked.map((t) => t.updatedAt ?? 0));
      const stalled = (t: Tracked) =>
        t.live &&
        t.updatedAt !== null &&
        t.lunarcrushTopic !== null &&
        !lc.skips(t.lunarcrushTopic) &&
        nowSec - t.updatedAt >= LUNARCRUSH_STALL_SEC &&
        nowSec - newestReport <= LUNARCRUSH_STALL_OTHERS_SEC &&
        (latest.get(t.identifier)?.lunarcrush?.observedAt ?? to) < to &&
        nowSec - (this.lunarcrushStallReadAt.get(t.identifier) ?? 0) >= LUNARCRUSH_STALL_RETRY_SEC;
      const queue = tracked
        .filter((t) => due(t, t.live ? liveRefresh : waitingRefresh) || stalled(t))
        .sort((a, b) => {
          const rank = (t: Tracked) => (stalled(t) ? 0 : t.live ? (others(t) < METHOD.minSources ? 1 : 2) : 3);
          return rank(a) - rank(b) || age(b, "lunarcrush") - age(a, "lunarcrush");
        });
      for (const t of queue.slice(0, this.cfg.maxLunarcrushPerTick ?? DEFAULT_LUNARCRUSH_PER_TICK)) {
        const topic = t.lunarcrushTopic!;
        if (stalled(t)) {
          this.lunarcrushStallReadAt.set(t.identifier, nowSec);
          report.notes.push(`lunarcrush: ${t.identifier} has had no report for ${Math.round((nowSec - t.updatedAt!) / 60)} min, its window read again`);
        }
        try {
          const n = await lc.creators(topic, to - MENTIONS_WINDOW_SEC, to);
          await this.store.addMeasurement(t.identifier, "lunarcrush", "creators", n, MENTIONS_WINDOW_SEC, new Date(to * 1000), { topic, from: to - MENTIONS_WINDOW_SEC, to });
          this.lunarcrushMissing.delete(t.identifier);
          ok("lunarcrush");
        } catch (e) {
          if (e instanceof PacedError) {
            report.notes.push(`lunarcrush: next call in ${Math.ceil(e.waitMs / 1000)}s`);
            break;
          }
          if (e instanceof LunarcrushResting) {
            report.notes.push(e.message);
            break;
          }
          if (e instanceof LunarcrushLocked || e instanceof LunarcrushNoReading) {
            report.notes.push(`${e.message} (${t.identifier})`);
            this.lunarcrushMissing.set(t.identifier, missingNote(e));
            continue;
          }
          fail("lunarcrush", t, e);
          if (!lc.available) break;
        }
      }
    };

    // Wikipedia: views of the trend's article on the latest published day, taken as soon as Wikimedia publishes it.
    const wikipediaSection = async () => {
      const newest = lastCompleteDay(nowMs);
      const newestYmd = newest.toISOString().slice(0, 10);
      const nowSec = Math.floor(nowMs / 1000);
      const dayOf = (t: Tracked) => {
        const r = latest.get(t.identifier)?.wikipedia;
        const ref = r?.ref as { day?: unknown; article?: unknown } | null | undefined;
        return r && typeof ref?.day === "string" && ref.article === t.article ? ref.day : null;
      };
      const due = tracked
        .filter((t) => t.article !== null)
        .filter((t) => {
          const day = dayOf(t);
          // No reading of this article yet (or none that names its day): as before, on the refresh.
          if (day === null) return age(t, "wikipedia") >= this.cfg.wikipediaRefreshSec;
          return day < newestYmd && nowSec - (this.wikipediaTriedAt.get(t.identifier) ?? 0) >= WIKIPEDIA_POLL_SEC;
        })
        .sort((a, b) => Number(b.live) - Number(a.live) || age(b, "wikipedia") - age(a, "wikipedia"));
      for (const t of due.slice(0, this.cfg.maxWikipediaPerTick)) {
        try {
          let views: number | null;
          let day: Date;
          if (dayOf(t) === null) {
            ({ views, day } = await this.sources.wikipedia.latestPageviews(t.article!, nowMs));
          } else {
            this.wikipediaTriedAt.set(t.identifier, nowSec);
            views = await this.sources.wikipedia.pageviews(t.article!, newest);
            day = newest;
            // Not published yet: asked again in WIKIPEDIA_POLL_SEC; the reading of the day before holds.
            if (views === null) continue;
          }
          const ymd = day.toISOString().slice(0, 10);
          const from = Date.parse(`${ymd}T00:00:00Z`) / 1000;
          await this.store.addMeasurement(t.identifier, "wikipedia", "pageviews", views, 86_400, now, { article: t.article!, project: this.sources.wikipedia.projectName, day: ymd, from, to: from + 86_400 });
          this.wikipediaTriedAt.delete(t.identifier);
          ok("wikipedia");
        } catch (e) {
          fail("wikipedia", t, e);
        }
      }
    };

    // GDELT: news articles over the last day, a few per tick.
    const gdeltSection = async () => {
      // GDELT is out of the method (weight 0): no reading of it counts, so none is taken (and none
      // taken before the switch to held readings can still count at it, so the switch makes no step).
      if (!(this.cfg.collectGdelt ?? METHOD.gdelt.weight > 0)) return;
      if (!this.sources.gdelt.available) {
        report.notes.push("gdelt: resting after rate limiting");
        return;
      }
      const searchable = (x: Tracked) => gdeltQuery(x.keywords) !== null;
      const due = [
        ...stalest("gdelt", this.cfg.gdeltRefreshSec, (x) => x.live && searchable(x)),
        ...stalest("gdelt", this.cfg.gdeltCandidateRefreshSec ?? this.cfg.gdeltRefreshSec, (x) => !x.live && searchable(x)),
      ].slice(0, this.cfg.maxGdeltPerTick);
      const deadline = Date.now() + (this.cfg.gdeltTickBudgetMs ?? DEFAULT_GDELT_TICK_BUDGET_MS);
      for (const t of due) {
        if (Date.now() > deadline) break;
        // The window ends at the tick's time, which the reading records.
        const to = Math.floor(nowMs / 1000);
        try {
          const n = await this.sources.gdelt.articles(t.keywords, to);
          if (n === null) {
            this.gdeltEmptyAt.set(t.identifier, nowMs / 1000);
            report.notes.push(`gdelt: no timeline for ${t.identifier}`);
            continue;
          }
          await this.store.addMeasurement(t.identifier, "gdelt", "articles", n, 86_400, new Date(to * 1000), windowRef(t.keywords, to));
          this.gdeltEmptyAt.delete(t.identifier);
          ok("gdelt");
        } catch (e) {
          fail("gdelt", t, e);
          if (!this.sources.gdelt.available) break;
        }
      }
    };

    // Nansen: one call for every crypto ticker when any reading is due.
    const nansenSection = async () => {
      const crypto = tracked.filter((t) => t.ticker !== null && (t.assetClass === CRYPTO || assetClassOf(t.identifier) === CRYPTO));
      if (!this.sources.nansen || crypto.length === 0 || !crypto.some((t) => age(t, "nansen") >= this.cfg.nansenRefreshSec)) return;
      try {
        const flows = await this.sources.nansen.netflow();
        const to = Math.floor(nowMs / 1000);
        for (const t of crypto) {
          // A ticker smart money did not trade has no flow: zero, not unknown.
          await this.store.addMeasurement(t.identifier, "nansen", "netflow_usd", flows.get(t.ticker!) ?? 0, 86_400, new Date(to * 1000), { from: to - 86_400, to, ticker: t.ticker!.toUpperCase() });
          ok("nansen");
        }
      } catch (e) {
        fail("nansen", null, e);
      }
    };

    // Bluesky: distinct authors of the posts matching the keywords over the last 24 hours (posts before the method's switch).
    const blueskySection = async () => {
      const bluesky = this.sources.bluesky;
      if (!bluesky) return;
      if (!bluesky.available) {
        report.notes.push("bluesky: resting after rate limiting");
        return;
      }
      const nowSec = Math.floor(nowMs / 1000);
      const refresh = this.cfg.blueskyRefreshSec ?? DEFAULT_BLUESKY_REFRESH_SEC;
      // A reading the method in force no longer counts (a count of posts once authors count), or one read with a query the
      // keywords no longer give (hashtags searched as words from the switch), is read again at once, live trends first.
      const outOfMethod = (t: Tracked) => {
        const r = latest.get(t.identifier)?.bluesky;
        return r !== undefined && (!readingCounts("bluesky", r, nowSec) || blueskyQuery(t.keywords, r.observedAt) !== blueskyQuery(t.keywords, nowSec));
      };
      const due = tracked
        .filter((t) => blueskyQuery(t.keywords, nowSec) !== null && (age(t, "bluesky") >= refresh || outOfMethod(t)))
        .sort((a, b) => Number(outOfMethod(b)) - Number(outOfMethod(a)) || Number(b.live) - Number(a.live) || age(b, "bluesky") - age(a, "bluesky"));
      let searches = 0;
      for (const t of due.slice(0, this.cfg.maxBlueskyPerTick ?? 10)) {
        if (searches >= (this.cfg.blueskySearchesPerTick ?? BLUESKY_SEARCHES_PER_TICK)) break;
        const to = nowSec;
        try {
          if (blueskyCountsAuthors(to)) {
            const c = await bluesky.authors(t.keywords, to - MENTIONS_WINDOW_SEC, to);
            searches += c.searches;
            if (!c.complete) report.notes.push(`bluesky: ${t.identifier} counted ${c.authors} authors in ${c.searches} searches, not every slice`);
            await this.store.addMeasurement(t.identifier, "bluesky", "authors", c.authors, MENTIONS_WINDOW_SEC, new Date(to * 1000), windowRef(t.keywords, to));
          } else {
            searches += 1;
            const n = await bluesky.mentions(t.keywords, to - MENTIONS_WINDOW_SEC, to);
            await this.store.addMeasurement(t.identifier, "bluesky", "posts", n, MENTIONS_WINDOW_SEC, new Date(to * 1000), windowRef(t.keywords, to));
          }
          ok("bluesky");
        } catch (e) {
          fail("bluesky", t, e);
          if (!bluesky.available) break;
        }
      }
    };

    // Hacker News: stories and comments mentioning the keywords over the last 24 hours.
    const hnSection = async () => {
      const hn = this.sources.hn;
      if (!hn) return;
      if (!hn.available) {
        report.notes.push("hn: resting after rate limiting");
        return;
      }
      const due = stalest("hn", this.cfg.hnRefreshSec ?? DEFAULT_HN_REFRESH_SEC, (x) => hnTerms(x.keywords).length > 0);
      for (const t of due.slice(0, this.cfg.maxHnPerTick ?? 10)) {
        const to = Math.floor(nowMs / 1000);
        try {
          const n = await hn.mentions(t.keywords, to - MENTIONS_WINDOW_SEC, to);
          await this.store.addMeasurement(t.identifier, "hn", "mentions", n, MENTIONS_WINDOW_SEC, new Date(to * 1000), windowRef(t.keywords, to));
          ok("hn");
        } catch (e) {
          fail("hn", t, e);
          if (!hn.available) break;
        }
      }
    };

    await Promise.all([lunarcrushSection(), wikipediaSection(), gdeltSection(), nansenSection(), blueskySection(), hnSection()]);
    return report;
  }
}
