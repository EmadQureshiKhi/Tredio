import { describe, expect, test } from "bun:test";
import { describeHealth, heldTrends, oracleFreshness, publicIssue, readingKeys } from "../src/status";

const SPONSOR = "8Y6p2utz4KwTVkNDHwvuTSWmdxgVVi8jEPv42Qv19QvU";
const KEEPER = "FLmgpNmij9jAGNDzSGZnK7nCTqBwdZqNtBJkBMwiufu5";

describe("public status", () => {
  test("says why a service is down without passing its errors on", () => {
    expect(publicIssue({ ok: true, latencyMs: 4, alerts: [] })).toBeNull();
    expect(publicIssue({ ok: false, latencyMs: null, alerts: [] })).toBe("not answering");
    expect(publicIssue({ ok: false, latencyMs: 2, alerts: ["balance: sponsor below 1 SOL", "budget: daily budget spent"] })).toBe("balance sponsor below 1 SOL");
    expect(publicIssue({ ok: false, latencyMs: 2, alerts: [] })).toBe("reports a problem");
  });

  test("reads when a service started, as unix seconds or an ISO time", () => {
    expect(describeHealth({ ok: true, startedAt: 1_794_000_000 }).startedAt).toBe(1_794_000_000);
    expect(describeHealth({ ok: true, startedAt: "2026-11-09T10:00:00.000Z" }).startedAt).toBe(Date.parse("2026-11-09T10:00:00.000Z") / 1000);
    expect(describeHealth({ ok: true }).startedAt).toBeNull();
  });

  test("finds the keys a service sends from, named at the top level or listed, with their SOL", () => {
    const sponsor = describeHealth({ ok: true, service: "sponsor", sponsor: { address: SPONSOR, sol: 2.5 }, alerts: { budget: "daily budget spent" }, lastWorkAt: 1_794_000_000 });
    expect(sponsor.wallets).toEqual([{ label: "sponsor", address: SPONSOR, sol: 2.5, min: null }]);
    expect(sponsor.alerts).toEqual(["budget: daily budget spent"]);
    expect(sponsor.lastWorkAt).toBe(1_794_000_000);
    const listed = describeHealth({ wallets: [{ label: "maker", address: KEEPER, sol: 0.1, min: 0.5 }, { address: "not an address", sol: 1 }], keeper: { address: KEEPER, sol: 0.1 } });
    expect(listed.wallets).toEqual([{ label: "maker", address: KEEPER, sol: 0.1, min: 0.5 }]);
  });

  test("the oracle's freshness comes from its newest update to a live trend, rotating ones aside", () => {
    const now = 10_000;
    const trends = [
      { identifier: "topic:a", status: "Active", updatedAt: now - 120 },
      { identifier: "topic:b", status: "Cooling", updatedAt: now - 2_000 },
      { identifier: "topic:c", status: "Active", updatedAt: now - 5_000 },
      { identifier: "topic:d", status: "Retired", updatedAt: now - 9_000 },
    ];
    expect(oracleFreshness(trends, 9_000n, new Set(["topic:c"]), 900, now)).toEqual({ live: 3, lastUpdateAt: now - 120, lastUpdateAgeSec: 120, staleTrends: 1, heldTrends: 0 });
    // A trend the method holds for want of live sources is held, not stale; a measurable one with an old update is still stale.
    expect(oracleFreshness(trends, 9_000n, new Set(["topic:c"]), 900, now, new Set(["topic:b"]))).toEqual({ live: 3, lastUpdateAt: now - 120, lastUpdateAgeSec: 120, staleTrends: 0, heldTrends: 1 });
    // Nothing live: the last run id (at least the report's time) stands in, and a small id is no time at all.
    expect(oracleFreshness([], 1_794_000_000n, new Set(), 900, 1_794_000_100).lastUpdateAgeSec).toBe(100);
    expect(oracleFreshness([], 7n, new Set(), 900, now).lastUpdateAgeSec).toBeNull();
  });

  test("a trend is held when fewer than two attention sources have a live reading, whatever else it has", () => {
    const now = 1_796_000_000;
    const r = (value: number, ageSec: number) => ({ value, windowSec: 86_400, observedAt: now - ageSec });
    const latest = new Map([
      // Two live attention sources: measured.
      ["topic:two", { bluesky: r(500, 600), wikipedia: r(80_000, 3_600) }],
      // One live source, a second past its window, and Hacker News (a boost, not a source): held.
      ["topic:one", { bluesky: r(500, 600), gdelt: r(900, 13 * 3_600), hn: r(50, 600) }],
      // Nothing read at all: held.
    ]);
    expect([...heldTrends(latest, ["topic:two", "topic:one", "topic:none"], now)].sort()).toEqual(["topic:none", "topic:one"]);
    // A relisted trend's readings sit under its topic's base name.
    expect([...heldTrends(latest, ["topic:two.2", "topic:none.3"], now)].sort()).toEqual(["topic:none.3"]);
    expect(readingKeys(["topic:two.2", "topic:one"])).toEqual(["topic:two.2", "topic:two", "topic:one"]);
  });
});
