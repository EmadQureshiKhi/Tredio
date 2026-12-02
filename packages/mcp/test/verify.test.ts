// The signature checks themselves are the SDK's (packages/sdk/test/audit.test.ts); this tests how a
// verified report is related to the trend's slot in the registry.
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import type { DecodedReport, tredio } from "@tredio/sdk";
import type { LiveTrend } from "../src/chain";
import { checkReviewBodies, reviewHash, trendAgainstReport } from "../src/verify";

const P = 1_000_000n;
function trend(index: bigint, raw: bigint, history: Array<[bigint, bigint]>): LiveTrend {
  const cps = history.map(([idx, run], i) => ({ at: BigInt(1000 + i), index: idx, run }));
  const slot = { index, raw, historyHead: 0, historyLen: cps.length, history: [...cps, ...Array(96 - cps.length).fill({ at: 0n, index: 0n, run: 0n })] } as unknown as tredio.Slot;
  return { slot: 2, number: 7, identifier: "topic:x", status: "active", slotData: slot };
}
const report = (runId: bigint, index: bigint): DecodedReport => ({ registry: "R" as Address, runId, observedAt: 1n, updates: [{ slot: 2, number: 7, index }] });

describe("trend against a verified report", () => {
  test("the newest report set the index exactly", () => {
    expect(trendAgainstReport(trend(41n * P, 41n * P, [[40n * P, 0n], [41n * P, 5n]]), report(5n, 41n * P)).verdict).toBe("matches");
  });
  test("clamped by the move limit still matches, and says so", () => {
    const v = trendAgainstReport(trend(60n * P, 90n * P, [[40n * P, 0n], [60n * P, 5n]]), report(5n, 90n * P));
    expect(v.verdict).toBe("matches");
    expect(v.clamped).toBe(true);
  });
  test("a later report moved it", () => {
    expect(trendAgainstReport(trend(43n * P, 43n * P, [[41n * P, 5n], [43n * P, 6n]]), report(5n, 41n * P)).verdict).toBe("precedes");
  });
  test("a signed value the slot does not hold is not applied", () => {
    expect(trendAgainstReport(trend(41n * P, 41n * P, [[41n * P, 5n]]), report(5n, 50n * P)).verdict).toBe("not_applied");
    expect(trendAgainstReport(trend(41n * P, 41n * P, [[41n * P, 4n]]), report(5n, 41n * P)).verdict).toBe("not_applied");
  });
  test("a report without the trend", () => {
    expect(trendAgainstReport(trend(41n * P, 41n * P, []), { ...report(5n, 1n), updates: [] }).verdict).toBe("not_in_report");
  });
});

describe("review bodies", () => {
  test("hashes the exact bytes", () => {
    const onChain = { requestHash: reviewHash('{"model":"m"}'), responseHash: reviewHash("ok") };
    expect(checkReviewBodies(onChain, { request: '{"model":"m"}', response: "ok" }).ok).toBe(true);
    expect(checkReviewBodies(onChain, { request: '{"model": "m"}', response: "ok" }).ok).toBe(false);
    expect(checkReviewBodies(onChain, null).bodiesAvailable).toBe(false);
  });
});
