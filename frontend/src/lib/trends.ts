import type { Reading, SourceName, Trend } from "@/lib/api";
import { compact } from "@/lib/format";
import { BLUESKY_AUTHORS_FROM_SEC, methodAt, readingCounts, SOURCE_MAX_AGE_SEC as AGE } from "@tredio/sdk/browser";

/**
 * Listings: a topic that retired and came back lists again as `<base>.2` up to `<base>.9`. People
 * know it by its name, and rules follow the topic, so the app names a listing by its topic and
 * resolves a topic to its newest listing, live ones first (as the backend and executor do).
 */

const VERSION = /\.([2-9])$/;

/** "equity:dal.2" is "equity:dal". */
export const baseIdentifier = (identifier: string) => identifier.replace(VERSION, "");

/** 1 for the first listing, 2 for "equity:dal.2". */
export const listingNumber = (identifier: string) => Number(identifier.match(VERSION)?.[1] ?? 1);

const TICKER_CLASSES = new Set(["crypto", "equity", "commodity", "fx"]);

/** A readable name from the identifier alone, for a trend listed without one: "topic:world-cup" is "World Cup", "equity:dal.2" is "DAL". */
export function nameFromIdentifier(identifier: string): string {
  const [assetClass = "", ...rest] = baseIdentifier(identifier).split(":");
  const slug = rest.join(":");
  if (!slug) return assetClass;
  if (TICKER_CLASSES.has(assetClass)) return slug.toUpperCase();
  return slug
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

/** The name a trend goes by: its display name, or one read from its identifier. */
export const trendName = (t: { displayName: string | null; identifier: string }) => t.displayName ?? nameFromIdentifier(t.identifier);

/** The newest listing of the topic `identifier` names, live ones first. */
export function newestListing<T extends { identifier: string; status: string; createdAt: number }>(trends: readonly T[], identifier: string): T | undefined {
  const base = baseIdentifier(identifier);
  const matches = trends.filter((t) => baseIdentifier(t.identifier) === base);
  const live = matches.filter((t) => t.status !== "retired");
  return [...(live.length > 0 ? live : matches)].sort((a, b) => b.createdAt - a.createdAt)[0];
}

/**
 * A trend's attention story in a few words: social creators (LunarCrush, across X, YouTube, TikTok,
 * Reddit, Instagram and news) or, without them, Bluesky posts, news articles, Wikipedia readers,
 * smart money and Hacker News mentions. Zero news or
 * Hacker News counts are left out: GDELT's usually means it did not answer, and most topics never
 * reach Hacker News.
 */
/** The index's cap in points: a trend past every answering source's saturation level reads exactly 100 until it fades. */
export const INDEX_CAP = 100;

/** What the cap means, for the badge's tooltip. */
export const CAP_NOTE = "Past every source's saturation level: the index reads the cap until attention fades. Perps and the coin keep trading; no new Up/Down series opens here.";

/** True when a trend reads the cap, so the chart is flat at the top and no new Up/Down series opens on it. */
export const atCap = (index: number) => index >= INDEX_CAP;

/**
 * Each source's window (`maxAgeSec` in packages/sdk/src/sources.ts). Since readings are held, a
 * reading past it still counts until its source sends a newer one; only a reading that had left it
 * before holding began, or a source the method leaves out, is out of the blend.
 */
export const SOURCE_MAX_AGE_SEC: Readonly<Record<SourceName, number>> = AGE;

/** True when a reading is out of the blend at `nowSec` (the SDK's `readingCounts`, the rule every signer applies). */
export const staleReading = (source: SourceName, reading: Pick<Reading, "observedAt"> | null, nowSec: number) => reading !== null && !readingCounts(source, reading, nowSec);

/** True when a reading is past its source's window but still counts: it is held until its source sends a newer one. */
export const heldReading = (source: SourceName, reading: Pick<Reading, "observedAt"> | null, nowSec: number) =>
  reading !== null && nowSec - reading.observedAt > SOURCE_MAX_AGE_SEC[source] && readingCounts(source, reading, nowSec);

/** Whether the method in force at `atSec` weighs `source` at all (GDELT left the blend when readings started to be held). */
export const inMethod = (source: SourceName, atSec: number) => methodAt(atSec)[source].weight > 0;

/**
 * What a Bluesky reading counts: distinct people posting from the method's switch (one account
 * counts once however often it posts), posts before it.
 */
export function blueskyUnit(r: Pick<Reading, "observedAt"> | null | undefined): { one: string; many: string; note: string } {
  return r && r.observedAt >= BLUESKY_AUTHORS_FROM_SEC ? { one: "person", many: "people", note: "24h, distinct people posting" } : { one: "post", many: "posts", note: "24h public posts" };
}

/** "1 post", "1.2K posts". */
const count = (n: number, one: string, many: string) => `${compact(n)} ${n === 1 ? one : many}`;

export function attentionStory(t: Trend): string[] {
  const out: string[] = [];
  const { lunarcrush, bluesky, gdelt, wikipedia, nansen, hn } = t.readings;
  if (lunarcrush) out.push(count(lunarcrush.value, "creator", "creators"));
  else if (bluesky) out.push(count(bluesky.value, blueskyUnit(bluesky).one, blueskyUnit(bluesky).many) + (blueskyUnit(bluesky).one === "person" ? " on Bluesky" : ""));
  if (gdelt && gdelt.value > 0 && inMethod("gdelt", t.updatedAt)) out.push(count(gdelt.value, "article", "articles"));
  if (wikipedia) out.push(count(wikipedia.value, "reader", "readers"));
  if (nansen) out.push(`smart money ${nansen.value >= 0 ? "+" : "-"}$${compact(Math.abs(nansen.value))}`);
  if (hn && hn.value > 0) out.push(`${compact(hn.value)} on Hacker News`);
  return out;
}
