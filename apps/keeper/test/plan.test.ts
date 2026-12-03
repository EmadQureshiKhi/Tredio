import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import type { RegistryView, tredio } from "@tredio/sdk";
import { plan } from "../src/plan";
import type { Snapshot } from "../src/snapshot";

const NOW = 1_800_000_000;
const A = (s: string) => s.padEnd(32, "1") as Address;
const NONE = "11111111111111111111111111111111" as Address;
const cfg = { windows: [86_400], coins: true, settleDelaySec: 30 };

function slot(number: number, over: Partial<tredio.Slot> = {}): tredio.Slot {
  return {
    createdAt: BigInt(NOW - 3600),
    updatedAt: BigInt(NOW - 60),
    statusSince: BigInt(NOW - 3600),
    belowFloorSince: 0n,
    index: 40_000_000n,
    raw: 40_000_000n,
    peak: 40_000_000n,
    number,
    status: 1,
    assetClass: 6,
    historyHead: 0,
    historyLen: 1,
    pendingCount: 0,
    settledHead: 0,
    settledLen: 0,
    pad: new Uint8Array(5),
    pending: new Array(64).fill(0n),
    settled: new Array(32).fill({ expiry: 0n, value: 0n, state: 0n }),
    history: [{ at: BigInt(NOW - 60), index: 40_000_000n, run: 5n }, ...new Array(95).fill({ at: 0n, index: 0n, run: 0n })],
    ...over,
  } as tredio.Slot;
}

function snap(over: Partial<Snapshot> = {}, slots: tredio.Slot[] = [slot(1)]): Snapshot {
  const trends = slots.map((s, i) => ({ slot: i, number: s.number, id: `trend-${s.number}`, status: (["", "active", "cooling", "retired"] as const)[s.status] as "active", index: Number(s.index), updated_at: Number(s.updatedAt), status_since: Number(s.statusSince) }));
  const registry: RegistryView = {
    params: { stalenessLimit: 900, staleRetireWindow: 21_600, retireWindow: 7_200, settlementTolerance: 900, maxFutureSkew: 60, maxReportAge: 600 },
    raw: { slots } as unknown as tredio.Registry,
    lastRunId: 5n,
    nextNumber: slots.length + 1,
    signers: [],
    threshold: 3,
    trends: trends.map((t) => ({ ...t, pendingDue: 0 })),
    freeSlots: [],
  };
  return { now: NOW, registry, series: [], heads: [], perpMarkets: [], positions: [], curves: [], expiredMarkets: new Map(), emptyPositions: [], ...over };
}

const position = (over: Partial<tredio.PerpPosition>) => ({
  address: A("pos"),
  data: { account: A("acct"), seq: 0n, trendNumber: 1, slot: 0, state: 0, isLong: true, leverageBps: 30_000, acceptableIndex: 0n, requestRun: 4n, deadline: BigInt(NOW + 100), entryIndex: 0n, qty: 0n, margin: 100_000_000n, entryFunding: 0n, openedAt: 0n, rentPayer: A("payer"), bump: 1, ...over } as tredio.PerpPosition,
});

describe("the keeper's plan", () => {
  test("a pending request is filled once a newer report exists, refunded after its deadline, left alone otherwise", () => {
    expect(plan(snap({ positions: [position({ requestRun: 4n })] }), cfg).map((a) => a.kind)).toContain("executePerp");
    expect(plan(snap({ positions: [position({ requestRun: 5n })] }), cfg).map((a) => a.kind)).not.toContain("executePerp");
    expect(plan(snap({ positions: [position({ requestRun: 5n, deadline: BigInt(NOW - 1) })] }), cfg).find((a) => a.kind === "executePerp")?.reason).toBe("deadline passed");
  });

  test("a 3x long below maintenance is liquidated", () => {
    const market = { address: A("mkt"), data: { trendNumber: 1, longQty: 5_982_053_820_000_000_000n, shortQty: 0n, cumLong: 0n, cumShort: 0n, lastTime: BigInt(NOW), lastMark: 50_000_000n, bump: 1 } as tredio.PerpMarket };
    const open = position({ state: 1, qty: 5_982_053_820_000_000_000n, entryIndex: 50_000_000n, margin: 99_700_897n });
    expect(plan(snap({ positions: [open], perpMarkets: [market] }, [slot(1, { index: 36_900_000n })]), cfg).map((a) => a.kind)).toContain("liquidate");
    expect(plan(snap({ positions: [open], perpMarkets: [market] }, [slot(1, { index: 40_000_000n })]), cfg).map((a) => a.kind)).not.toContain("liquidate");
  });

  test("series open for active fresh trends below the cap, and coins are created", () => {
    const kinds = plan(snap(), cfg).map((a) => a.kind);
    expect(kinds).toContain("openSeries");
    expect(kinds).toContain("createCurve");
    expect(plan(snap({}, [slot(1, { index: 100_000_000n })]), cfg).map((a) => a.kind)).not.toContain("openSeries");
    expect(plan(snap({}, [slot(1, { updatedAt: BigInt(NOW - 1000) })]), cfg).map((a) => a.kind)).not.toContain("openSeries");
  });

  test("stale trends retire, unless every live trend went stale together (an oracle outage)", () => {
    const stale = BigInt(NOW - 22_000);
    expect(plan(snap({}, [slot(1, { updatedAt: stale }), slot(2)]), cfg).filter((a) => a.kind === "retire").length).toBe(1);
    expect(plan(snap({}, [slot(1, { updatedAt: stale }), slot(2, { updatedAt: stale })]), cfg).filter((a) => a.kind === "retire").length).toBe(0);
  });

  test("an expired market: cancel first, then sweep and collect, then close once empty", () => {
    const series = { address: A("ser"), data: { id: 7n, market: A("mkt"), expiry: BigInt(NOW - 100), outcome: 1 } as tredio.Series };
    const seat = (owner: Address) => ({ owner, usdc: 5n, up: 0n, down: 0n, orders: 0, pad: 0 });
    const m = (len: number[], fees: bigint, owners: Address[]) => ({ len, fees, seats: owners.map(seat), rentPayer: A("payer") }) as unknown as tredio.Market;
    const kinds = (mk: tredio.Market) => plan(snap({ series: [series], expiredMarkets: new Map([[7n, mk]]) }), cfg).map((a) => a.kind).filter((k) => ["cancelExpired", "sweepFees", "collect", "closeMarket"].includes(k));
    expect(kinds(m([1, 0, 0, 0], 5n, [A("a")]))).toEqual(["cancelExpired"]);
    expect(kinds(m([0, 0, 0, 0], 5n, [A("a"), NONE]))).toEqual(["sweepFees", "collect"]);
    expect(kinds(m([0, 0, 0, 0], 0n, [NONE]))).toEqual(["closeMarket"]);
  });

  test("empty positions close once their series is finished, at most ten a scan, rent to the payer", () => {
    const open = { address: A("open"), data: { id: 1n, market: NONE, expiry: BigInt(NOW + 500), outcome: 0 } as tredio.Series };
    const done = { address: A("done"), data: { id: 2n, market: NONE, expiry: BigInt(NOW - 500), outcome: 2 } as tredio.Series };
    const pos = (i: number, series: bigint) => ({ address: A(`pos${i}`), data: { series, account: A("acct"), up: 0n, down: 0n, bump: 255, rentPayer: A("payer") } as tredio.Position });
    const empty = [pos(0, 1n), ...Array.from({ length: 12 }, (_, i) => pos(i + 1, 2n))];
    const closes = plan(snap({ series: [open, done], emptyPositions: empty }), cfg).filter((a) => a.kind === "closePosition");
    expect(closes.length).toBe(10);
    expect(closes.every((a) => a.args.series === A("done") && a.args.rentPayer === A("payer"))).toBe(true);
  });
});
