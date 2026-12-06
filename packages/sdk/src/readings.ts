// How each attention source is asked, so the backend's collector and every oracle signer send the
// same request for a reading and read the answer the same way. A reading carries a ref (its terms
// and its exact window), and a signer that sends the request again for that window gets the same
// count back, up to posts indexed, classified or deleted since.
import { BLUESKY_AUTHORS_FROM_SEC, type SourceName } from "./method";

/** LunarCrush, Bluesky, Hacker News and GDELT readings count the 24 hours that end at the reading's time. */
export const MENTIONS_WINDOW_SEC = 86_400;
/** Wikipedia readings count one complete UTC day of the English Wikipedia. */
export const WIKIPEDIA_PROJECT = "en.wikipedia";

export const BLUESKY_API = "https://api.bsky.app";
/** Bluesky reports at most this many hits for a search. */
export const BLUESKY_HITS_CAP = 10_000;
export const HN_API = "https://hn.algolia.com/api/v1";
export const HN_MAX_KEYWORDS = 3;
export const GDELT_API = "https://api.gdeltproject.org/api/v2/doc/doc";
export const LUNARCRUSH_API = "https://lunarcrush.com/api4/public";
export const WIKIMEDIA_API = "https://wikimedia.org/api/rest_v1";

/**
 * What a reading counted. `from` and `to` are unix seconds; `to` equals the reading's `observedAt`.
 * Keyword sources name the keywords their query was built from; LunarCrush names its topic;
 * Wikipedia names its article and project; Nansen names the ticker whose flow it is.
 */
export interface ReadingRef {
  from: number;
  to: number;
  keywords?: string[];
  topic?: string;
  article?: string;
  project?: string;
  ticker?: string;
}

export function queryString(params: Record<string, string | number | undefined>): string {
  return Object.entries(params)
    .filter((p): p is [string, string | number] => p[1] !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
}

const iso = (sec: number) => new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * From this time a hashtag keyword is searched on Bluesky as its word (`#SpotifyWrapped` as `SpotifyWrapped`, which the
 * search also finds inside the tag). Bluesky reads a `#tag` anywhere in a query as a filter on the whole search, so one
 * hashtag among the terms left only the posts carrying that tag (Premier League's four terms found 1 post in six hours
 * where its phrase alone finds about 600), and a hashtag alone is refused (HTTP 400). Windows ending earlier keep the
 * query they were read with, so signers count them again exactly.
 */
export const BLUESKY_TAG_WORDS_FROM_SEC = Date.UTC(2026, 11, 6, 17, 30, 0) / 1000;

/**
 * A Bluesky search from keywords, for a window ending at `toSec`: phrases quoted, terms joined by `|` (OR). Cashtags
 * are dropped: the search tokenizes `$` away, so `$ONE` would count every post saying "one"; crypto trends carry the
 * token's name as a keyword too. Hashtags are searched as words from BLUESKY_TAG_WORDS_FROM_SEC.
 */
export function blueskyQuery(keywords: readonly string[], toSec: number): string | null {
  const words = (k: string) => (toSec >= BLUESKY_TAG_WORDS_FROM_SEC ? k.replace(/(^|\s)#+/g, "$1") : k);
  const terms = [...new Set(keywords.map((k) => k.trim()).filter((k) => !k.startsWith("$")).map((k) => words(k).replace(/["|()]/g, "").trim()).filter((k) => k.length >= 2))].slice(0, 5);
  if (terms.length === 0) return null;
  return terms.map((t) => (/\s/.test(t) ? `"${t}"` : t)).join(" | ");
}

/** Posts matching `q` in [fromSec, toSec]; `hitsTotal` counts every match, so one hit per page is enough. */
export function blueskySearchUrl(q: string, fromSec: number, toSec: number, base = BLUESKY_API): string {
  return `${base}/xrpc/app.bsky.feed.searchPosts?${queryString({ q, since: iso(fromSec), until: iso(toSec), limit: 1 })}`;
}

/** A Bluesky search answers at most this many posts; an answer that carries a cursor has more in its slice. */
export const BLUESKY_PAGE = 100;
/** The shortest slice a window is split into (Bluesky's AppView refuses cursor paging without an account). */
export const BLUESKY_MIN_SLICE_SEC = 60;
/** At most this many searches per reading; a window that needs more counts the authors its searches saw. */
export const BLUESKY_MAX_SEARCHES = 200;
/** Counting stops at this many distinct authors, where the method's scale saturates. */
export const BLUESKY_AUTHORS_CAP = 1_000;

/** Whether a Bluesky reading whose window ends at `toSec` counts distinct authors (from the method's switch) or posts (before it). */
export const blueskyCountsAuthors = (toSec: number) => toSec >= BLUESKY_AUTHORS_FROM_SEC;

/** One page of the newest posts matching `q` in [fromSec, toSec) (Bluesky's `since` is inclusive, `until` exclusive). */
export function blueskyPageUrl(q: string, fromSec: number, toSec: number, base = BLUESKY_API): string {
  return `${base}/xrpc/app.bsky.feed.searchPosts?${queryString({ q, since: iso(fromSec), until: iso(toSec), limit: BLUESKY_PAGE, sort: "latest" })}`;
}

/** The authors (DIDs) of a page's posts, and whether its slice holds more posts than the page. */
export function parseBlueskyPage(json: unknown): { authors: string[]; more: boolean } {
  const j = json as { posts?: unknown; cursor?: unknown } | null;
  if (!j || typeof j !== "object" || (j.posts !== undefined && !Array.isArray(j.posts))) throw new Error("bluesky: malformed searchPosts response");
  const authors: string[] = [];
  for (const p of (j.posts as unknown[] | undefined) ?? []) {
    const did = (p as { author?: { did?: unknown } } | null)?.author?.did;
    if (typeof did !== "string" || !did.startsWith("did:")) throw new Error("bluesky: a post without its author");
    authors.push(did);
  }
  return { authors, more: typeof j.cursor === "string" && j.cursor.length > 0 };
}

/**
 * Distinct authors of the posts matching `q` in [fromSec, toSec): one account counts once however
 * many times it posts. A search answers one page of the newest posts and Bluesky refuses the cursor
 * for the next page without an account, so a slice whose answer has more is split in two and each
 * half searched, newest first, down to BLUESKY_MIN_SLICE_SEC; every post seen adds its author.
 * Stops at BLUESKY_AUTHORS_CAP authors or BLUESKY_MAX_SEARCHES searches. The same answers give the
 * same count, so a signer that searches the same window again counts the same authors, up to posts
 * indexed or deleted since. `complete` is false when a slice of the shortest length still had more
 * posts than a page (an account posting a hundred times a minute hides others' posts that minute) or
 * the searches ran out first.
 */
export async function countBlueskyAuthors(
  q: string,
  fromSec: number,
  toSec: number,
  get: (url: string) => Promise<unknown>,
  base = BLUESKY_API,
): Promise<{ authors: number; searches: number; complete: boolean }> {
  const seen = new Set<string>();
  const slices: Array<[number, number]> = [[fromSec, toSec]];
  let searches = 0;
  let complete = true;
  while (slices.length > 0) {
    if (seen.size >= BLUESKY_AUTHORS_CAP) return { authors: BLUESKY_AUTHORS_CAP, searches, complete: true };
    if (searches >= BLUESKY_MAX_SEARCHES) return { authors: seen.size, searches, complete: false };
    const [a, b] = slices.pop()!;
    searches++;
    const page = parseBlueskyPage(await get(blueskyPageUrl(q, a, b, base)));
    for (const did of page.authors) seen.add(did);
    if (!page.more) continue;
    if (b - a <= BLUESKY_MIN_SLICE_SEC) {
      complete = false;
      continue;
    }
    const mid = a + Math.floor((b - a) / 2);
    // Popped last in, first out: the newer half is searched first.
    slices.push([a, mid], [mid, b]);
  }
  return { authors: Math.min(seen.size, BLUESKY_AUTHORS_CAP), searches, complete };
}

export function parseBlueskyHits(json: unknown): number {
  const total = (json as { hitsTotal?: unknown } | null)?.hitsTotal;
  // Bluesky leaves hitsTotal out when nothing matched.
  if (total === undefined) return 0;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) throw new Error("bluesky: malformed searchPosts response");
  return Math.min(total, BLUESKY_HITS_CAP);
}

/**
 * Distinct Hacker News search terms, at most three. Cashtags are dropped: Algolia finds nothing for
 * `$PLTR`, and the bare ticker (`ONE`, `DOT`) is often an everyday word.
 */
export function hnTerms(keywords: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of keywords) {
    if (k.trim().startsWith("$")) continue;
    const t = k.trim().replace(/"/g, "").trim();
    if (t.length < 2 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out.slice(0, HN_MAX_KEYWORDS);
}

/**
 * Stories and comments mentioning `term` created after `fromSec` (and at or before `toSec` when
 * given), without typo tolerance: with it, "Starlink" also matches "Starling".
 */
export function hnSearchUrl(term: string, fromSec: number, toSec?: number, base = HN_API): string {
  const filters = toSec === undefined ? `created_at_i>${Math.floor(fromSec)}` : `created_at_i>${Math.floor(fromSec)},created_at_i<=${Math.floor(toSec)}`;
  return `${base}/search_by_date?${queryString({ query: term, numericFilters: filters, hitsPerPage: 1, typoTolerance: "false" })}`;
}

export function parseHnHits(json: unknown): number {
  const n = (json as { nbHits?: unknown } | null)?.nbHits;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error("hn: malformed search response");
  return n;
}

/**
 * A GDELT query from keywords: phrases quoted, ORed in parentheses. GDELT rejects words under
 * three letters, and cashtags are not news vocabulary, so both are dropped.
 */
export function gdeltQuery(keywords: readonly string[]): string | null {
  const terms = keywords.map((k) => k.trim().replace(/["()]/g, "")).filter((k) => !k.startsWith("$") && k.replace(/\s/g, "").length >= 3);
  if (terms.length === 0) return null;
  const quoted = [...new Set(terms)].slice(0, 5).map((t) => (/\s/.test(t) ? `"${t}"` : t));
  return quoted.length === 1 ? quoted[0]! : `(${quoted.join(" OR ")})`;
}

/** GDELT's "YYYYMMDDHHMMSS" (UTC). */
export const gdeltStamp = (sec: number) => new Date(sec * 1000).toISOString().replace(/[-:T]/g, "").slice(0, 14);

/** The article volume timeline of `q` over exactly [fromSec, toSec], so the same window can be asked again later. */
export function gdeltTimelineUrl(q: string, fromSec: number, toSec: number, base = GDELT_API): string {
  return `${base}?${queryString({ query: q, mode: "timelinevolraw", startdatetime: gdeltStamp(fromSec), enddatetime: gdeltStamp(toSec), format: "json" })}`;
}

/** GDELT answered, but with nothing a reading can come from (see parseTimeline). */
export class GdeltEmpty extends Error {
  constructor(readonly reason: string) {
    super(`gdelt: ${reason}`);
  }
}

/** How far behind the window's end (or now) GDELT's newest data may be before the timeline is stale. */
export const GDELT_STALE_SEC = 6 * 3600;

/** Seconds since the epoch from GDELT's "20261013T041500Z". */
export function gdeltDate(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) / 1000 : null;
}

/**
 * Sum of the article counts in a `timelinevolraw` response. Throws GdeltEmpty when there is no
 * reading to take: an empty object (GDELT answers both "nothing matched" and some throttled
 * requests with `{}`), a timeline that ends hours before `nowSec` (GDELT cuts a timeline off where
 * its index stops), or one whose `norm` (every article GDELT monitored in each interval) is zero
 * across the day or stops hours before the window ends. Each means GDELT's index was not keeping
 * up, and recorded as zero it would drag the index of a trend that is all over the news.
 */
export function parseTimeline(body: string, nowSec: number = Date.now() / 1000): number {
  let json: { timeline?: Array<{ data?: Array<{ date?: unknown; value?: unknown; norm?: unknown }> }> };
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error(`gdelt: ${body.slice(0, 120)}`);
  }
  const series = json.timeline?.[0]?.data;
  if (!series || series.length === 0) throw new GdeltEmpty("no timeline");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const lastAt = gdeltDate(series.at(-1)!.date);
  if (lastAt !== null && nowSec - lastAt > GDELT_STALE_SEC) throw new GdeltEmpty("index is behind");
  if (series.some((p) => p.norm !== undefined)) {
    const monitored = series.filter((p) => num(p.norm) > 0);
    if (monitored.length === 0) throw new GdeltEmpty("index shows no articles monitored today");
    const newestAt = gdeltDate(monitored.at(-1)!.date);
    if (lastAt !== null && newestAt !== null && lastAt - newestAt > GDELT_STALE_SEC) throw new GdeltEmpty("index is behind");
  }
  return series.reduce((a, p) => a + num(p.value), 0);
}

const pad = (n: number) => String(n).padStart(2, "0");
/** "YYYY-MM-DD" of the UTC day that contains `sec`. */
export const utcDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

/** Human views of `article` on the UTC day `day` ("YYYY-MM-DD"). */
export function wikipediaViewsUrl(article: string, day: string, project = WIKIPEDIA_PROJECT, base = WIKIMEDIA_API): string {
  const d = `${day.replace(/-/g, "")}00`;
  return `${base}/metrics/pageviews/per-article/${project}/all-access/user/${encodeURIComponent(article)}/daily/${d}/${d}`;
}

export function wikipediaViewsUrlFor(article: string, day: Date, project = WIKIPEDIA_PROJECT): string {
  return wikipediaViewsUrl(article, `${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`, project);
}

export function parseWikipediaViews(json: unknown): number {
  const items = (json as { items?: Array<{ views?: unknown }> } | null)?.items ?? [];
  return items.reduce((a, i) => a + (typeof i.views === "number" ? i.views : 0), 0);
}

/**
 * LunarCrush (https://lunarcrush.com/api4): social posts on X, YouTube, TikTok, Reddit, Instagram and
 * news, filtered for spam and classified to topics. A reading is the number of distinct creators who
 * posted about the topic, summed over the 24 hourly buckets of its window: one account posting a
 * hundred times counts once an hour. LunarCrush keeps classifying posts for hours after they are
 * made, most of them in the first two hours, so a window ends on an hour boundary at least
 * LUNARCRUSH_LAG_SEC before it is read. Measured on 2026-12-04 and 06: an hour that had just closed
 * gained 14 to 50% more creators over the next hours (a spike in $orcl's last hours took its window
 * from 645 to 858 creators between one and three hours after it closed, enough for signers counting
 * later to refuse it), an hour two hours closed about 10%, older hours a few percent, so a window read
 * two hours on comes back within a few percent when counted again, well inside a signer's tolerance.
 */
export const LUNARCRUSH_LAG_SEC = 7_200;
export const LUNARCRUSH_BUCKET_SEC = 3_600;

/**
 * A topic as LunarCrush names topics: lowercase letters, digits, spaces, `#` and `$`, accents
 * dropped and other characters read as spaces ("Star Wars: Starfighter" is "star wars starfighter").
 * Null when nothing usable is left.
 */
export function lunarcrushTopic(text: string): string | null {
  const t = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9#$ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length >= 2 && t.length <= 64 && /[a-z0-9]/.test(t) ? t : null;
}

/** The hourly buckets that start in [fromSec, toSec): `end` names the last bucket's start (LunarCrush includes it). */
export function lunarcrushSeriesUrl(topic: string, fromSec: number, toSec: number, base = LUNARCRUSH_API): string {
  return `${base}/topic/${encodeURIComponent(topic)}/time-series/v1?${queryString({ bucket: "hour", start: fromSec, end: toSec - LUNARCRUSH_BUCKET_SEC })}`;
}

/** LunarCrush answered, but with nothing a reading can come from: the topic is another one, unknown, or the window is incomplete. */
export class LunarcrushNoReading extends Error {
  constructor(readonly reason: string) {
    super(`lunarcrush: ${reason}`);
  }
}

/**
 * Distinct creators per hour summed over the window's 24 buckets. LunarCrush answers a topic it
 * does not know under another name (`jensen huang` comes back as the `$huang` coin) or with no
 * buckets at all; both are no reading (LunarcrushNoReading), never a count of zero. A cashtag is
 * the one exception: LunarCrush answers it under its asset's topic (`$sol` comes back as `solana`),
 * which is the asset the ticker names. A topic it knows has a bucket for every hour, so a missing
 * bucket means an incomplete answer; a bucket in which nobody posted leaves `contributors_created`
 * out, and counts zero.
 */
export function parseLunarcrushSeries(json: unknown, topic: string, fromSec: number, toSec: number): number {
  const j = json as { config?: { topic?: unknown }; data?: unknown } | null;
  if (!j || typeof j !== "object" || !Array.isArray(j.data)) throw new Error("lunarcrush: malformed time-series response");
  const named = typeof j.config?.topic === "string" ? j.config.topic : null;
  if (named === null || (named !== topic && !topic.startsWith("$"))) throw new LunarcrushNoReading(`asked for "${topic}", answered for "${named ?? "nothing"}"`);
  if (j.data.length === 0) throw new LunarcrushNoReading(`no data for "${topic}"`);
  const seen = new Set<number>();
  let sum = 0;
  for (const row of j.data as Array<Record<string, unknown>>) {
    const time = row?.time;
    if (typeof time !== "number" || !Number.isInteger(time) || time < fromSec || time >= toSec) continue;
    const n = row.contributors_created ?? 0;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error("lunarcrush: malformed time-series bucket");
    if (time % LUNARCRUSH_BUCKET_SEC !== 0 || seen.has(time)) throw new Error("lunarcrush: malformed time-series bucket");
    seen.add(time);
    sum += n;
  }
  const expected = Math.round((toSec - fromSec) / LUNARCRUSH_BUCKET_SEC);
  if (seen.size !== expected) throw new LunarcrushNoReading(`${seen.size} of ${expected} hourly buckets`);
  return sum;
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= 5 && v.every((k) => typeof k === "string" && k.length > 0 && k.length <= 60);

/** The ref of a reading if it is well formed, else null. */
export function readRef(raw: unknown): ReadingRef | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.from !== "number" || typeof r.to !== "number" || !Number.isInteger(r.from) || !Number.isInteger(r.to)) return null;
  const out: ReadingRef = { from: r.from, to: r.to };
  if (r.keywords !== undefined) {
    if (!isStringArray(r.keywords)) return null;
    out.keywords = [...r.keywords];
  }
  for (const k of ["topic", "article", "project", "ticker"] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== "string" || (r[k] as string).length === 0 || (r[k] as string).length > 256) return null;
    out[k] = r[k] as string;
  }
  return out;
}

/**
 * Why a reading's window is not the one the method counts, or null when it is: a 24-hour window
 * ending at the reading's time for keyword sources, one whole UTC day ending at the reading's time
 * for Wikipedia, 24 whole hours for LunarCrush, and nothing later than `nowSec` (plus a minute of
 * clock skew).
 */
export function windowProblem(source: SourceName, reading: { windowSec: number; observedAt: number }, ref: ReadingRef, nowSec: number): string | null {
  if (ref.to !== reading.observedAt) return "its window does not end at its time";
  if (ref.to > nowSec + 60) return "its window ends in the future";
  if (ref.to - ref.from !== MENTIONS_WINDOW_SEC || reading.windowSec !== MENTIONS_WINDOW_SEC) return "its window is not the method's 24 hours";
  if (source === "wikipedia" && ref.from % 86_400 !== 0) return "its window is not a whole UTC day";
  if (source === "lunarcrush" && ref.to % LUNARCRUSH_BUCKET_SEC !== 0) return "its window does not end on an hour";
  return null;
}
