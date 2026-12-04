import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { KeyRing, keyId } from "../src/budget";
import type { Sql } from "../src/db";
import { CallPacer, PacedError } from "../src/sources/pacer";
import { testDb } from "./helpers";

let sql: Sql;
beforeAll(async () => {
  sql = await testDb();
});
afterAll(async () => {
  await sql.end();
});

/** A clock that only moves when a wait asks it to. */
function clock(start = Date.UTC(2026, 9, 13, 12, 0, 0)) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

const opts = { minGapMs: 20_000, maxGapMs: 90_000, keyGapMs: 600_000, keyJitter: 0.3 };

describe("CallPacer", () => {
  test("runs calls one at a time with a gap between the configured bounds after each", async () => {
    const c = clock();
    const starts: number[] = [];
    const ends: number[] = [];
    const pacer = new CallPacer("t", opts, c.now, () => 0.5, c.sleep);
    const call = async () => {
      starts.push(c.now());
      c.advance(1000);
      ends.push(c.now());
    };
    await Promise.all([pacer.run(call, true), pacer.run(call, true), pacer.run(call, true)]);
    expect(starts).toHaveLength(3);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - ends[i - 1]!).toBe(55_000);
  });

  test("gaps stay within their bounds for any draw", () => {
    for (const r of [0, 0.25, 0.999]) {
      const pacer = new CallPacer("t", opts, () => 0, () => r);
      const g = pacer.gap();
      expect(g).toBeGreaterThanOrEqual(opts.minGapMs);
      expect(g).toBeLessThanOrEqual(opts.maxGapMs);
    }
  });

  test("a caller that cannot wait is told when the next call is due instead of queueing", async () => {
    const c = clock();
    const pacer = new CallPacer("t", opts, c.now, () => 0, c.sleep);
    await pacer.run(async () => undefined, true);
    expect(pacer.waitMs()).toBe(20_000);
    await expect(pacer.run(async () => undefined, false)).rejects.toBeInstanceOf(PacedError);
    c.advance(20_000);
    expect(pacer.waitMs()).toBe(0);
    await pacer.run(async () => undefined, false);
  });

  test("a call in flight makes the next one not due", async () => {
    const c = clock();
    const pacer = new CallPacer("t", opts, c.now, () => 0, c.sleep);
    let release!: () => void;
    const running = pacer.run(() => new Promise<void>((r) => (release = r)), true);
    await Promise.resolve();
    expect(pacer.waitMs()).toBeGreaterThan(0);
    release();
    await running;
  });

  test("a key rests for its jittered gap after each use", () => {
    for (const [r, expected] of [
      [0, 420_000],
      [0.5, 600_000],
      [1, 780_000],
    ] as const) {
      const c = clock();
      const pacer = new CallPacer("t", opts, c.now, () => r);
      pacer.used("k");
      expect(pacer.keyReady("k")).toBe(false);
      expect(pacer.keyWaitMs("k")).toBe(expected);
      c.advance(expected);
      expect(pacer.keyReady("k")).toBe(true);
    }
  });

  test("refuses gap bounds that cannot work", () => {
    expect(() => new CallPacer("t", { ...opts, minGapMs: 10, maxGapMs: 5 })).toThrow();
    expect(() => new CallPacer("t", { ...opts, keyJitter: 1 })).toThrow();
  });
});

describe("KeyRing hourly release", () => {
  test("a key may spend only its share of the day so far, plus slack", async () => {
    let at = new Date("2026-10-13T00:30:00Z");
    const ring = new KeyRing(sql, "pace-a", ["only"], { daily: 48, hourlySlack: 1 }, () => at);
    // Hour 0: 48 * 1/24 = 2, plus 1 slack.
    expect((await ring.usage())[0]!.left).toBe(3);
    for (let i = 0; i < 3; i++) expect(await ring.take(1)).not.toBeNull();
    expect(await ring.take(1)).toBeNull();
    at = new Date("2026-10-13T05:10:00Z");
    // Hour 5: 48 * 6/24 = 12, plus 1, minus the 3 spent.
    expect((await ring.usage())[0]!.left).toBe(10);
    // The full day still counts toward the collector's planning.
    expect(await ring.dailyAllowance()).toBe(48);
  });

  test("a custom choice picks among the ready keys", async () => {
    const at = new Date("2026-10-13T12:00:00Z");
    const ring = new KeyRing(sql, "pace-b", ["a", "b", "c"], { daily: 10 }, () => at);
    const lease = await ring.take(1, () => true, (ready) => ready.find((u) => u.keyId === keyId("c"))!);
    expect(lease?.key).toBe("c");
  });
});
