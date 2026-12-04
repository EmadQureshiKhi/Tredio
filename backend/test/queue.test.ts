import { describe, expect, test } from "bun:test";
import { rankQueue, READING_MAX_AGE_SEC, usable } from "../src/queue";
import type { Candidate, Reading, SourceName } from "../src/store";

const NOW = 1_791_720_000;
const candidate = (identifier: string, assetClass = 6, ticker: string | null = null): Candidate => ({
  id: 1,
  identifier,
  displayName: identifier,
  assetClass,
  keywords: [],
  article: null,
  ticker,
  summary: null,
  source: "lunarcrush_topic",
  sourceRef: {},
  surfacer: null,
  status: "approved",
  confidence: 0.9,
  ai: {},
  decidedBy: "radar",
  reviewRequestHash: null,
  reviewResponseHash: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
});
const at = (value: number, ageSec: number): Reading => ({ value, windowSec: 86_400, observedAt: NOW - ageSec });
const opts = { nowSec: NOW, confirmNetflowUsd: 100_000, tradable: new Set(["BTC"]) };

describe("oracle queue", () => {
  test("offers only candidates with the readings the oracle still accepts: two live attention sources", () => {
    const latest = new Map<string, Partial<Record<SourceName, Reading>>>([
      // A LunarCrush count from 17 hours ago (past its 16) and a fresh Bluesky one: one source left, so no index.
      ["equity:stale", { lunarcrush: at(70, 61_200), bluesky: at(30, 600) }],
      // A day-old Wikipedia count is still within its two days.
      ["topic:wiki", { lunarcrush: at(5, 61_200), wikipedia: at(90_000, 86_400), bluesky: at(50, 600) }],
      ["topic:loud", { lunarcrush: at(900, 600), bluesky: at(80, 600) }],
      // One busy source alone never lists.
      ["topic:one-source", { lunarcrush: at(9_000, 600) }],
      // Fresh, but zero everywhere: an index of 0 never lists.
      ["topic:silent", { lunarcrush: at(0, 600), wikipedia: at(0, 600) }],
      // Smart money confirmed, but only by an expired reading.
      ["crypto:old-flow", { lunarcrush: at(800, 600), bluesky: at(80, 600), nansen: at(500_000, 50_000) }],
      ["crypto:eth", { lunarcrush: at(3_000, 600), bluesky: at(80, 600), nansen: at(1_200_000, 600) }],
      ["crypto:btc", { lunarcrush: at(10, 600), bluesky: at(80, 600), nansen: at(150_000, 600) }],
      ["crypto:near", { lunarcrush: at(5_000, 600), bluesky: at(80, 600), nansen: at(20_000, 600) }],
    ]);
    const approved = [...latest.keys(), "topic:unmeasured"].map((id) => candidate(id, id.startsWith("crypto:") ? 0 : 6, id.startsWith("crypto:") ? id.slice(7).toUpperCase() : null));
    // assets with asset perps first, then the most-mentioned.
    expect(rankQueue(approved, latest, opts).map((c) => c.identifier)).toEqual(["crypto:btc", "crypto:eth", "topic:loud", "topic:wiki"]);
  });

  test("a kept (pinned) topic goes first, and a pinned crypto one needs no smart-money inflow", () => {
    const latest = new Map<string, Partial<Record<SourceName, Reading>>>([
      ["crypto:btc", { lunarcrush: at(10, 600), bluesky: at(80, 600), nansen: at(150_000, 600) }],
      // Smart money is selling both.
      ["crypto:eth", { lunarcrush: at(3_000, 600), bluesky: at(80, 600), nansen: at(-281_000, 600) }],
      ["crypto:sol", { lunarcrush: at(9_000, 600), bluesky: at(80, 600), nansen: at(-281_000, 600) }],
      ["topic:loud", { lunarcrush: at(900, 600), wikipedia: at(4_000, 600) }],
      // A pin never makes an unmeasured topic listable.
      ["topic:kept-silent", { lunarcrush: at(0, 600), bluesky: at(0, 600) }],
    ]);
    const approved = [...latest.keys()].map((id) => candidate(id, id.startsWith("crypto:") ? 0 : 6, id.startsWith("crypto:") ? id.slice(7).toUpperCase() : null));
    const pinned = new Set(["crypto:eth", "topic:kept-silent"]);
    expect(rankQueue(approved, latest, { ...opts, pinned }).map((c) => c.identifier)).toEqual(["crypto:eth", "crypto:btc", "topic:loud"]);
    expect(rankQueue(approved, latest, opts).map((c) => c.identifier)).toEqual(["crypto:btc", "topic:loud"]);
  });

  test("Bluesky measures a candidate beside another source, and ranks it while LunarCrush is silent; Hacker News never counts as one", () => {
    const latest = new Map<string, Partial<Record<SourceName, Reading>>>([
      ["topic:bsky-small", { bluesky: at(20, 600), wikipedia: at(1_000, 600) }],
      ["topic:bsky-big", { bluesky: at(400, 600), wikipedia: at(1_000, 600) }],
      // 1,000 LunarCrush creators rank between 400 and 20 Bluesky posts (about a third as many).
      ["topic:x", { lunarcrush: at(1_000, 600), wikipedia: at(1_000, 600) }],
      ["topic:hn-only", { hn: at(80, 600) }],
      ["topic:bsky-and-hn", { bluesky: at(999, 600), hn: at(80, 600) }],
    ]);
    const approved = [...latest.keys()].map((id) => candidate(id));
    expect(rankQueue(approved, latest, opts).map((c) => c.identifier)).toEqual(["topic:bsky-big", "topic:x", "topic:bsky-small"]);
  });

  test("a reading is usable up to its source's age limit, inclusive", () => {
    expect(usable(at(5, READING_MAX_AGE_SEC.gdelt), "gdelt", NOW)).toBe(5);
    expect(usable(at(5, READING_MAX_AGE_SEC.gdelt + 1), "gdelt", NOW)).toBeNull();
    expect(usable(undefined, "lunarcrush", NOW)).toBeNull();
  });
});
