import { BLUESKY_API, blueskyQuery, blueskySearchUrl, countBlueskyAuthors, parseBlueskyHits } from "@tredio/sdk";
import { query } from "./http";
import { Polite, type PoliteOptions, TtlCache } from "./polite";

// The search itself is the SDK's, so the oracle's signers send the same request for a reading.
export { BLUESKY_API, BLUESKY_HITS_CAP, blueskyQuery } from "@tredio/sdk";

/**
 * Bluesky's public AppView (https://docs.bsky.app), keyless. Two reads:
 * - `app.bsky.feed.searchPosts`: posts matching a query in a window. Readings count the distinct
 *   authors of those posts (the SDK's countBlueskyAuthors, a search per slice of the window); before
 *   the method's switch they counted `hitsTotal`, every match (capped at 10,000), in one call.
 *   Keywords are ORed with `|` in one query (the search ignores a literal "OR"); hashtags go in as words
 *   (the search reads a `#tag` as a filter on the whole query), from the SDK's BLUESKY_TAG_WORDS_FROM_SEC.
 * - `app.bsky.unspecced.getTrends`: the topics trending on Bluesky now, which the radar reads.
 * `public.api.bsky.app` refuses search (403), so both go to `api.bsky.app`. The AppView rate
 * limits per IP (3,000 requests per 5 minutes); requests here are spaced a second apart.
 */

export const BLUESKY_SPACING_MS = 1_000;
const TRENDS_TTL_MS = 10 * 60_000;

export interface BlueskyTrend {
  topic: string;
  displayName: string;
  description: string | null;
  postCount: number;
  category: string | null;
  /** `hot`, `trending` or `cooling`. */
  status: string | null;
  startedAt: string | null;
  /** The trend's feed on bsky.app. */
  link: string | null;
}

export class Bluesky {
  readonly http: Polite;
  private readonly trendsCache: TtlCache<BlueskyTrend[]>;

  constructor(
    private readonly baseUrl = BLUESKY_API,
    opts: Partial<PoliteOptions> = {},
  ) {
    this.http = new Polite("bluesky", { spacingMs: BLUESKY_SPACING_MS, ...opts });
    this.trendsCache = new TtlCache(TRENDS_TTL_MS, opts.now);
  }

  get available(): boolean {
    return this.http.available;
  }

  /** Posts matching any keyword in [fromSec, toSec], capped at 10,000 by Bluesky. */
  async mentions(keywords: readonly string[], fromSec: number, toSec: number): Promise<number> {
    const q = blueskyQuery(keywords, toSec);
    if (q === null) throw new Error("bluesky: no keyword to search");
    return parseBlueskyHits(await this.http.json(blueskySearchUrl(q, fromSec, toSec, this.baseUrl)));
  }

  /** Distinct authors of the posts matching any keyword in [fromSec, toSec), with the searches it took. */
  async authors(keywords: readonly string[], fromSec: number, toSec: number): Promise<{ authors: number; searches: number; complete: boolean }> {
    const q = blueskyQuery(keywords, toSec);
    if (q === null) throw new Error("bluesky: no keyword to search");
    return countBlueskyAuthors(q, fromSec, toSec, (url) => this.http.json(url), this.baseUrl);
  }

  /** Topics trending on Bluesky now, fetched at most once every ten minutes. */
  trends(limit = 25): Promise<BlueskyTrend[]> {
    return this.trendsCache.get(async () => parseTrends(await this.http.json(`${this.baseUrl}/xrpc/app.bsky.unspecced.getTrends?${query({ limit })}`)));
  }
}

export function parseTrends(json: unknown): BlueskyTrend[] {
  const rows = (json as { trends?: unknown })?.trends;
  if (!Array.isArray(rows)) throw new Error("bluesky: malformed getTrends response");
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  const out: BlueskyTrend[] = [];
  for (const r of rows as Array<Record<string, unknown>>) {
    const displayName = str(r.displayName);
    const topic = str(r.topic);
    if (!displayName || !topic) continue;
    const link = str(r.link);
    out.push({
      topic,
      displayName,
      description: str(r.description),
      postCount: typeof r.postCount === "number" && Number.isFinite(r.postCount) ? r.postCount : 0,
      category: str(r.category),
      status: str(r.status),
      startedAt: str(r.startedAt),
      link: link ? (link.startsWith("/") ? `https://bsky.app${link}` : link) : null,
    });
  }
  return out;
}
