// How each attention source is asked, so the backend's collector and every oracle signer send the
// same request for a reading and read the answer the same way. A reading carries a ref (its terms
// and its exact window), and a signer that sends the request again for that window gets the same
// count back, up to posts indexed or deleted since.
import type { SourceName } from "./method";

/** Elfa, Bluesky, Hacker News and GDELT readings count the 24 hours that end at the reading's time. */
export const MENTIONS_WINDOW_SEC = 86_400;
/** Wikipedia readings count one complete UTC day of the English Wikipedia. */
export const WIKIPEDIA_PROJECT = "en.wikipedia";

export const BLUESKY_API = "https://api.bsky.app";
/** Bluesky reports at most this many hits for a search. */
export const BLUESKY_HITS_CAP = 10_000;
export const HN_API = "https://hn.algolia.com/api/v1";
export const HN_MAX_KEYWORDS = 3;
export const GDELT_API = "https://api.gdeltproject.org/api/v2/doc/doc";
export const ELFA_API = "https://api.elfa.ai";
export const WIKIMEDIA_API = "https://wikimedia.org/api/rest_v1";

/**
 * What a reading counted. `from` and `to` are unix seconds; `to` equals the reading's `observedAt`.
 * Keyword sources name the keywords their query was built from; Wikipedia names its article and
 * project; Nansen names the ticker whose flow it is.
 */
export interface ReadingRef {
  from: number;
  to: number;
  keywords?: string[];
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
 * A Bluesky search from keywords: phrases quoted, terms joined by `|` (OR). Cashtags are dropped:
 * the search tokenizes `$` away, so `$ONE` would count every post saying "one". Crypto trends
 * carry the token's name as a keyword too.
 */
export function blueskyQuery(keywords: readonly string[]): string | null {
  const terms = [...new Set(keywords.map((k) => k.trim()).filter((k) => !k.startsWith("$")).map((k) => k.replace(/["|()]/g, "").trim()).filter((k) => k.length >= 2))].slice(0, 5);
  if (terms.length === 0) return null;
  return terms.map((t) => (/\s/.test(t) ? `"${t}"` : t)).join(" | ");
}

/** Posts matching `q` in [fromSec, toSec]; `hitsTotal` counts every match, so one hit per page is enough. */
export function blueskySearchUrl(q: string, fromSec: number, toSec: number, base = BLUESKY_API): string {
  return `${base}/xrpc/app.bsky.feed.searchPosts?${queryString({ q, since: iso(fromSec), until: iso(toSec), limit: 1 })}`;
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

/** Elfa keyword-mentions parameters: any of the first five keywords, over [fromSec, toSec]. */
export function elfaMentionsParams(keywords: readonly string[], fromSec: number, toSec: number): Record<string, string | number> {
  return { keywords: keywords.slice(0, 5).join(","), from: fromSec, to: toSec, limit: 1, searchType: "or" };
}

export function elfaMentionsUrl(keywords: readonly string[], fromSec: number, toSec: number, base = ELFA_API): string {
  return `${base}/v2/data/keyword-mentions?${queryString(elfaMentionsParams(keywords, fromSec, toSec))}`;
}

export function parseElfaTotal(json: unknown): number {
  const j = json as { success?: boolean; metadata?: { total?: unknown } } | null;
  const total = j?.metadata?.total;
  if (j?.success !== true || typeof total !== "number" || !Number.isFinite(total) || total < 0) throw new Error("elfa: malformed keyword-mentions response");
  return total;
}

/** The query string a keyword source sends for `keywords`, or null when none of them is searchable there. */
export function sourceQuery(source: Exclude<SourceName, "wikipedia" | "nansen">, keywords: readonly string[]): string | null {
  if (source === "bluesky") return blueskyQuery(keywords);
  if (source === "gdelt") return gdeltQuery(keywords);
  if (source === "hn") return hnTerms(keywords).length > 0 ? hnTerms(keywords).join("\n") : null;
  return keywords.length > 0 ? keywords.slice(0, 5).join(",") : null;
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
  for (const k of ["article", "project", "ticker"] as const) {
    if (r[k] === undefined) continue;
    if (typeof r[k] !== "string" || (r[k] as string).length === 0 || (r[k] as string).length > 256) return null;
    out[k] = r[k] as string;
  }
  return out;
}

/**
 * Why a reading's window is not the one the method counts, or null when it is: a 24-hour window
 * ending at the reading's time for keyword sources, one whole UTC day ending at the reading's time
 * for Wikipedia, and nothing later than `nowSec` (plus a minute of clock skew).
 */
export function windowProblem(source: SourceName, reading: { windowSec: number; observedAt: number }, ref: ReadingRef, nowSec: number): string | null {
  if (ref.to !== reading.observedAt) return "its window does not end at its time";
  if (ref.to > nowSec + 60) return "its window ends in the future";
  if (ref.to - ref.from !== MENTIONS_WINDOW_SEC || reading.windowSec !== MENTIONS_WINDOW_SEC) return "its window is not the method's 24 hours";
  if (source === "wikipedia" && ref.from % 86_400 !== 0) return "its window is not a whole UTC day";
  return null;
}
