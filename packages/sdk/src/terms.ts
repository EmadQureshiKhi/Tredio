// What a trend's readings may search for, fixed by what its listing put on chain, so whoever runs
// the collector or the coordinator cannot widen a query ("the") to inflate a count. A listing
// records the trend's identifier, its asset class, the asset's ticker and, when an AI review proposed
// it, the SHA-256 of the review's request and response bodies; the response names the trend's
// keywords and Wikipedia article.
//
// - Reviewed trends: the keywords are exactly the review's (normalized as the backend normalizes
//   them) and the article is the review's, when it names one.
// - Trends without a review, or whose review proposed none of its keywords for this identifier:
//   each keyword and the article must spell the identifier's slug ("Star Wars: Starfighter" for
//   `topic:star-wars-starfighter`), and a cashtag must be the trend's own ticker.
// - A review recorded on chain that cannot be fetched (or does not hash to the recorded values)
//   binds nothing: the readings that need terms cannot be checked until it can.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { lunarcrushTopic, WIKIPEDIA_PROJECT } from "./readings";

export const TREND_ASSET_CLASSES = ["crypto", "equity", "commodity", "fx", "person", "politics", "topic"] as const;
export const MAX_IDENTIFIER_LENGTH = 64;
const IDENTIFIER_RE = /^[a-z0-9:._-]{1,64}$/;

/** A slug from free text: lowercase words joined by hyphens. */
export function slugify(raw: string, max = 48): string {
  return raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

/** `<class>:<slug>`, or null when nothing usable is left. */
export function identifierFor(cls: string, slug: string): string | null {
  const s = slugify(slug, MAX_IDENTIFIER_LENGTH - cls.length - 1);
  if (!s) return null;
  const id = `${cls}:${s}`;
  return IDENTIFIER_RE.test(id) ? id : null;
}

/** The identifier without a listing's version (`topic:x.2` is `topic:x`). */
export const baseIdentifier = (identifier: string) => identifier.replace(/\.([2-9])$/, "");

/** The part after the class (`topic:dune-part-three` gives `dune-part-three`). */
export function slugOfIdentifier(identifier: string): string {
  const base = baseIdentifier(identifier);
  const colon = base.indexOf(":");
  return colon >= 0 ? base.slice(colon + 1) : base;
}

export function assetClassName(identifier: string): (typeof TREND_ASSET_CLASSES)[number] {
  const prefix = identifier.split(":")[0] ?? "";
  return identifier.includes(":") && (TREND_ASSET_CLASSES as readonly string[]).includes(prefix) ? (prefix as (typeof TREND_ASSET_CLASSES)[number]) : "topic";
}

/** The ticker of a crypto or equity trend: its on-chain asset when set, else its slug (`crypto:sol` gives `SOL`). */
export function trendTicker(identifier: string, asset: string | null): string | null {
  const cls = assetClassName(identifier);
  if (cls !== "crypto" && cls !== "equity") return null;
  if (asset && /^[A-Z0-9]{1,16}$/.test(asset.toUpperCase())) return asset.toUpperCase();
  const slug = slugOfIdentifier(identifier);
  return /^[a-z0-9]{1,15}$/.test(slug) ? slug.toUpperCase() : null;
}

/**
 * True when `text` spells the slug: the same words, in order, with any case and punctuation, and
 * as a phrase (with spaces) when the slug has more than one word, so every query built from it
 * searches that exact phrase.
 */
export function spellsSlug(text: string, slug: string): boolean {
  const t = text.trim().replace(/_/g, " ");
  if (!t || slugify(t, MAX_IDENTIFIER_LENGTH) !== slug) return false;
  return !slug.includes("-") || /\s/.test(t);
}

/** An AI review as the backend serves it (GET /v1/reviews/<hash>): the exact request and response bodies. */
export interface ReviewBodies {
  request: string;
  response: string;
}

const hex = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));

/** True when the bodies hash (SHA-256 of their UTF-8 bytes) to the values a listing recorded. */
export function reviewMatches(r: ReviewBodies, requestHash: string, responseHash: string): boolean {
  return hex(r.request) === requestHash.toLowerCase() && hex(r.response) === responseHash.toLowerCase();
}

/** The JSON the model answered with: Anthropic's text blocks, or an OpenAI-style chat completion's message. */
export function reviewAnswer(response: string): unknown {
  let body: { content?: Array<{ type?: string; text?: unknown }>; choices?: Array<{ message?: { content?: unknown } }> };
  try {
    body = JSON.parse(response);
  } catch {
    return null;
  }
  let text: string | null = null;
  if (Array.isArray(body?.content)) text = body.content.flatMap((b) => (b?.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("");
  else if (typeof body?.choices?.[0]?.message?.content === "string") text = body.choices[0].message.content as string;
  if (!text) return null;
  try {
    return JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, ""));
  } catch {
    return null;
  }
}

/** What a review bound for one trend: its keywords as the backend normalized them, and its article. */
export interface ReviewedTerms {
  keywords: string[];
  article: string | null;
}

/**
 * The review's terms for `identifier`: the one item whose identifier (class and slug, or the
 * ticker for crypto and equity) is the trend's, normalized as the backend normalizes an
 * assessment. Null when no item, or more than one, names this identifier.
 */
export function reviewedTerms(review: ReviewBodies, identifier: string, asset: string | null): ReviewedTerms | null {
  const answer = reviewAnswer(review.response) as { items?: unknown } | null;
  const items = Array.isArray(answer?.items) ? (answer.items as Array<Record<string, unknown>>) : [];
  const base = baseIdentifier(identifier);
  const ticker = trendTicker(base, asset);
  const matches = items.filter((it) => {
    if (!it || typeof it !== "object" || typeof it.asset_class !== "string" || !Array.isArray(it.keywords)) return false;
    const cls = it.asset_class;
    if (typeof it.slug === "string" && it.slug && identifierFor(cls, it.slug) === base) return true;
    // A crypto or equity item also names the trend by its own ticker: as the identifier's slug, or as
    // the listing's asset (same class). Only the item's ticker counts: a review of several coins names
    // each coin once, so every other item must miss.
    if ((cls !== "crypto" && cls !== "equity") || typeof it.ticker !== "string") return false;
    const own = it.ticker.replace(/^\$/, "").trim();
    if (!own) return false;
    return identifierFor(cls, own.toLowerCase()) === base || (ticker !== null && assetClassName(base) === cls && own.toUpperCase() === ticker);
  });
  if (matches.length !== 1) return null;
  const it = matches[0]!;
  const keywords = [...new Set((it.keywords as unknown[]).filter((k): k is string => typeof k === "string").map((k) => k.trim()).filter((k) => k.length > 0 && k.length <= 60))].slice(0, 5);
  if (ticker && !keywords.some((k) => k.toUpperCase() === `$${ticker}`)) keywords.unshift(`$${ticker}`);
  if (keywords.length === 0) return null;
  const article = typeof it.wikipedia_article === "string" ? it.wikipedia_article.trim().replace(/ /g, "_") || null : null;
  return { keywords: keywords.slice(0, 5), article };
}

/** A trend as its listing recorded it on chain. */
export interface ListedTrend {
  identifier: string;
  /** The ticker bytes of the listing (crypto), or null. */
  asset: string | null;
  /** SHA-256 (hex) of the AI review's bodies, or null when the listing recorded none. */
  reviewRequestHash: string | null;
  reviewResponseHash: string | null;
}

/** The terms a trend's readings may use. */
export interface BoundTerms {
  slug: string;
  ticker: string | null;
  /** "review": a fetched review that hashes to the chain's values fixes the keywords; "identifier": the slug does; "unavailable": a recorded review could not be read. */
  basis: "review" | "identifier" | "unavailable";
  /** The exact keyword list (basis "review"), else null (each keyword must spell the slug). */
  keywords: string[] | null;
  /** The exact article (a reviewed article), else null (it must spell the slug). */
  article: string | null;
}

/**
 * The terms bound to a trend. `review` is the review the listing recorded, already fetched (null
 * when the listing recorded none, or "unavailable" when it could not be fetched or did not match the hashes).
 */
export function boundTerms(t: ListedTrend, review: ReviewBodies | null | "unavailable"): BoundTerms {
  const slug = slugOfIdentifier(t.identifier);
  const ticker = trendTicker(t.identifier, t.asset);
  const reviewed = Boolean(t.reviewRequestHash && t.reviewResponseHash);
  if (reviewed && (review === "unavailable" || review === null || !reviewMatches(review, t.reviewRequestHash!, t.reviewResponseHash!))) {
    return { slug, ticker, basis: "unavailable", keywords: null, article: null };
  }
  const terms = reviewed && review && review !== "unavailable" ? reviewedTerms(review, t.identifier, t.asset) : null;
  if (!terms) return { slug, ticker, basis: "identifier", keywords: null, article: null };
  return { slug, ticker, basis: "review", keywords: terms.keywords, article: terms.article };
}

/** A keyword the identifier binds without a review: a spelling of its slug, or its own cashtag. */
export function spellsTrend(keyword: string, b: Pick<BoundTerms, "slug" | "ticker">): boolean {
  if (b.ticker && keyword.trim().toUpperCase() === `$${b.ticker}`) return true;
  return !keyword.trim().startsWith("$") && spellsSlug(keyword, b.slug);
}

/**
 * The keywords and article the collector measures a trend with: the bound ones where the terms fix
 * them, else the ones it was given that the identifier binds (each keyword spelling the slug), else
 * the slug's own words. Null keywords while a recorded review is unavailable (measure nothing that
 * no signer could check).
 */
export function termsToMeasure(b: BoundTerms, given: { keywords: readonly string[]; article: string | null }): { keywords: string[] | null; article: string | null } {
  if (b.basis === "unavailable") return { keywords: null, article: null };
  const article = b.article ?? (given.article && spellsSlug(given.article, b.slug) ? given.article : null);
  if (b.keywords) return { keywords: [...b.keywords], article };
  const kept = [...new Set(given.keywords.map((k) => k.trim()))].filter((k) => spellsTrend(k, b)).slice(0, 5);
  if (kept.length > 0) return { keywords: kept, article };
  const words = b.slug.replace(/[-_.:]+/g, " ").trim();
  return { keywords: b.ticker ? [`$${b.ticker}`] : words ? [words] : null, article };
}

/**
 * The LunarCrush topic a trend's readings count: its own cashtag for crypto and equity (`$sol`), else
 * the first keyword its review bound, else its slug's words ("star wars starfighter"). One rule with
 * no choice in it, so whoever runs the collector cannot pick whichever topic counts the most. Null
 * while a recorded review is unavailable, or when nothing usable is left.
 */
export function lunarcrushTopicOf(b: BoundTerms): string | null {
  if (b.basis === "unavailable") return null;
  if (b.ticker) return lunarcrushTopic(`$${b.ticker}`);
  if (b.keywords && b.keywords.length > 0) return lunarcrushTopic(b.keywords[0]!);
  return lunarcrushTopic(b.slug.replace(/[-_.:]+/g, " "));
}

/**
 * Whether a reading's ref names terms the trend binds: "ok", "unbound" (it names a keyword, article,
 * project or ticker the trend does not bind: a signer refuses it), or "unknown" (the terms cannot
 * be checked now: the reading stays unverified).
 */
export function refBinding(
  source: "lunarcrush" | "bluesky" | "gdelt" | "hn" | "wikipedia" | "nansen",
  ref: { keywords?: string[]; topic?: string; article?: string; project?: string; ticker?: string },
  b: BoundTerms,
): "ok" | "unbound" | "unknown" {
  if (source === "nansen") return b.ticker && ref.ticker?.toUpperCase() === b.ticker ? "ok" : "unbound";
  if (source === "lunarcrush") {
    if (!ref.topic) return "unbound";
    if (b.basis === "unavailable") return "unknown";
    return ref.topic === lunarcrushTopicOf(b) ? "ok" : "unbound";
  }
  if (source === "wikipedia") {
    if (!ref.article || (ref.project ?? WIKIPEDIA_PROJECT) !== WIKIPEDIA_PROJECT) return "unbound";
    if (b.article) return ref.article === b.article ? "ok" : "unbound";
    if (b.basis === "unavailable") return "unknown";
    return spellsSlug(ref.article, b.slug) ? "ok" : "unbound";
  }
  if (!ref.keywords || ref.keywords.length === 0) return "unbound";
  if (b.basis === "unavailable") return "unknown";
  if (b.keywords) return ref.keywords.length === b.keywords.length && ref.keywords.every((k, i) => k === b.keywords![i]) ? "ok" : "unbound";
  return ref.keywords.every((k) => spellsTrend(k, b)) ? "ok" : "unbound";
}
