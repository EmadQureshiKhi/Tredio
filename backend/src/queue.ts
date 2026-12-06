import { ATTENTION_SOURCES, METHOD, SOURCE_MAX_AGE_SEC } from "@tredio/sdk";
import { CRYPTO } from "./identifiers";
import type { Candidate, Reading, SourceName } from "./store";

/**
 * The oracle's candidate queue. The oracle measures candidates through the collector and
 * ignores a reading older than its source's `maxAgeSec`, so a candidate is offered only while it
 * has a reading the oracle can use: one it cannot measure, or crypto smart money has not
 * confirmed, would be turned down and only cost a run its turn.
 */

/** The oracle's `maxAgeSec` per source, from the table the oracle and its signers use. */
export const READING_MAX_AGE_SEC: Readonly<Record<SourceName, number>> = SOURCE_MAX_AGE_SEC;

/**
 * Sources that measure attention on their own and that the method weighs (GDELT is at weight 0 since
 * readings are held). Smart money only shapes an index alongside them, and Hacker News only lifts
 * one (it counts for tech topics and is silent on the rest). The method measures a trend only with
 * `METHOD.minSources` of them live.
 */
const ATTENTION: readonly SourceName[] = ATTENTION_SOURCES.filter((s) => METHOD[s].weight > 0);

/**
 * LunarCrush counts about three distinct creators for every Bluesky post on the same terms (the live
 * trends of 2026-12-04 ran from one to five): a Bluesky count times this ranks with LunarCrush's.
 */
export const BLUESKY_TO_LUNARCRUSH = 3;

/** A reading's value while the oracle still accepts it, otherwise null. */
export function usable(r: Reading | undefined, source: SourceName, nowSec: number): number | null {
  return r !== undefined && nowSec - r.observedAt <= READING_MAX_AGE_SEC[source] ? r.value : null;
}

/**
 * A topic's social attention in the last day, on one scale: LunarCrush's distinct creators when it
 * has a usable reading, else Bluesky's posts scaled to LunarCrush, else LunarCrush's last count
 * however old. The queue ranks candidates by it, and rotation compares a live trend with the queue by it.
 */
export function mentionsOf(r: Partial<Record<SourceName, Reading>> | undefined, nowSec: number): number {
  const lunarcrush = usable(r?.lunarcrush, "lunarcrush", nowSec);
  if (lunarcrush !== null) return lunarcrush;
  const bluesky = usable(r?.bluesky, "bluesky", nowSec);
  return bluesky !== null ? bluesky * BLUESKY_TO_LUNARCRUSH : (r?.lunarcrush?.value ?? 0);
}

export interface QueueOptions {
  nowSec: number;
  /** Net smart-money inflow (USD, 24h) a crypto candidate needs, as the oracle requires. */
  confirmNetflowUsd: number;
  /** Tickers with asset perps, upper case. */
  tradable: ReadonlySet<string>;
  /**
   * Topics an admin kept live (base identifiers). Pins go only on live trends, so a pinned topic
   * waiting here was retired and lists again: it goes first and, if crypto, needs no smart-money
   * inflow (the oracle vouches for it on the pin).
   */
  pinned?: ReadonlySet<string>;
  /** Community picks with their watchers (see `communityPicks`): after kept topics, most awaited first. */
  picks?: ReadonlyMap<string, number>;
}

/**
 * Approved candidates the oracle could list now, in priority order: kept (pinned) topics, community picks, then assets with asset perps
 * (their cards trade them), then the most-discussed (LunarCrush's creators, or Bluesky's posts while LunarCrush is silent). The oracle takes the queue in turns, so the
 * order decides who goes first in each turn and the filter keeps turns for candidates that can win.
 */
export function rankQueue(approved: readonly Candidate[], latest: ReadonlyMap<string, Partial<Record<SourceName, Reading>>>, opts: QueueOptions): Candidate[] {
  return approved
    .map((c) => {
      const r = latest.get(c.identifier) ?? {};
      const read = (s: SourceName) => usable(r[s], s, opts.nowSec);
      // The oracle lists a candidate only with enough live attention sources, and only one with some attention.
      const live = ATTENTION.filter((s) => read(s) !== null);
      const measurable = live.length >= METHOD.minSources && live.some((s) => (read(s) ?? 0) > 0);
      const kept = opts.pinned?.has(c.identifier) ? 1 : 0;
      const confirmed = c.assetClass !== CRYPTO || kept === 1 || (read("nansen") ?? 0) >= Math.max(opts.confirmNetflowUsd, 1e-9);
      const assetPerp = c.assetClass === CRYPTO && c.ticker !== null && opts.tradable.has(c.ticker.toUpperCase()) ? 1 : 0;
      // LunarCrush's count when it has one, else Bluesky's scaled to it, so ranking survives a LunarCrush outage.
      const pick = opts.picks?.get(c.identifier) ?? 0;
      return { c, ok: measurable && confirmed, kept, pick, assetPerp, mentions: mentionsOf(r, opts.nowSec) };
    })
    .filter((x) => x.ok)
    .sort((x, y) => y.kept - x.kept || y.pick - x.pick || y.assetPerp - x.assetPerp || y.mentions - x.mentions || x.c.identifier.localeCompare(y.c.identifier))
    .map((x) => x.c);
}

export interface PickRules {
  /** Distinct signed-in accounts that must wait on a candidate ("Notify me") before it is a pick. */
  minWatchers: number;
  /** At most this many picks at once, so the community lifts a few topics without taking over the queue. */
  max: number;
}

/**
 * Community picks (identifier to watchers): the candidates most accounts wait on, among those ready to list. Each needs
 * `minWatchers` accounts, and only the top `max` count (most watchers, then the queue's order). A
 * pick is tried before the rest of the queue but still has to pass the oracle's own listing
 * checks, smart-money inflow for crypto included.
 */
export function communityPicks(ready: readonly Candidate[], watchers: ReadonlyMap<number, number>, rules: PickRules): Map<string, number> {
  return new Map(
    ready
      .map((c, i) => ({ c, i, n: watchers.get(c.id) ?? 0 }))
      .filter((x) => x.n >= rules.minWatchers)
      .sort((a, b) => b.n - a.n || a.i - b.i)
      .slice(0, rules.max)
      .map((x) => [x.c.identifier, x.n] as const),
  );
}
