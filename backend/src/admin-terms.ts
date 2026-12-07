import { slugOfIdentifier, spellsSlug, spellsTrend, trendTicker } from "@tredio/sdk";

/**
 * An admin's edit of a candidate's terms. A reviewed candidate's listing binds the AI review's keywords
 * and article (packages/sdk/src/terms.ts), so terms an admin changes are no longer the review's: the
 * review is dropped and the listing binds the identifier's name instead, which each keyword must spell
 * (or be its own ticker's cashtag), as the article must, or no signer would sign the listing.
 * `drop`: the review goes; `wrong`: terms that would not bind once it does.
 */
export function adminTermsEdit(
  current: { identifier: string; keywords: readonly string[]; article: string | null; ticker: string | null; reviewRequestHash: string | null },
  edits: { identifier?: string; keywords?: readonly string[]; article?: string | null },
): { drop: boolean; wrong: string[] } {
  const keywordsChanged = edits.keywords !== undefined && JSON.stringify(edits.keywords) !== JSON.stringify(current.keywords);
  const articleChanged = edits.article !== undefined && edits.article !== current.article;
  if (current.reviewRequestHash === null || (!keywordsChanged && !articleChanged)) return { drop: false, wrong: [] };
  const target = edits.identifier ?? current.identifier;
  const bound = { slug: slugOfIdentifier(target), ticker: trendTicker(target, current.ticker) };
  const article = edits.article !== undefined ? edits.article : current.article;
  const wrong = [...(edits.keywords ?? current.keywords).filter((k) => !spellsTrend(k, bound)), ...(article !== null && !spellsSlug(article, bound.slug) ? [article] : [])];
  return { drop: true, wrong };
}
