import { HN_API, hnSearchUrl, hnTerms, parseHnHits } from "@tredio/sdk";
import { Polite, type PoliteOptions } from "./polite";

// The search itself is the SDK's, so the oracle's signers send the same request for a reading.
export { HN_API, HN_MAX_KEYWORDS, hnTerms } from "@tredio/sdk";

/**
 * Hacker News through Algolia's search API (https://hn.algolia.com/api), keyless (10,000 requests
 * an hour per IP). `search_by_date` with a `created_at_i` filter and `hitsPerPage=1` reads
 * `nbHits`: stories and comments mentioning a keyword in the window. Algolia has no OR across
 * phrases, so each keyword is one call (at most three) and the counts are summed. Typo tolerance
 * is off: with it, "Starlink" also matches "Starling" and inflates counts tenfold.
 */
export class HackerNews {
  readonly http: Polite;

  constructor(
    private readonly baseUrl = HN_API,
    opts: Partial<PoliteOptions> = {},
  ) {
    this.http = new Polite("hn", { spacingMs: 500, ...opts });
  }

  get available(): boolean {
    return this.http.available;
  }

  /**
   * Stories and comments mentioning any keyword after `fromSec` (and at or before `toSec` when
   * given, so the same window can be counted again later), summed over the keywords.
   */
  async mentions(keywords: readonly string[], fromSec: number, toSec?: number): Promise<number> {
    const terms = hnTerms(keywords);
    if (terms.length === 0) throw new Error("hn: no keyword to search");
    let total = 0;
    for (const term of terms) total += parseHnHits(await this.http.json(hnSearchUrl(term, fromSec, toSec, this.baseUrl)));
    return total;
  }
}
