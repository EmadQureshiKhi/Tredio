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
    settled: new Array(32).fill({ expiry: 0n, value: 0n, state: 0, held: 0, pad: new Uint8Array(2), refs: 0 }),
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
    ext: null,
  };
  return { now: NOW, registry, series: [], heads: [], perpMarkets: [], positions: [], curves: [], expiredMarkets: new Map(), liveMarkets: new Map(), emptyPositions: [], poolExt: null, legacy: new Map(), ...over };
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

  test("a pending close has no deadline: it is executed once a newer report exists or its trend retired, never for the deadline alone", () => {
    const closing = (over: Partial<tredio.PerpPosition>) => position({ state: 2, qty: 1n, ...over });
    expect(plan(snap({ positions: [closing({ requestRun: 4n })] }), cfg).find((a) => a.kind === "executePerp")?.reason).toBe("a newer report exists");
    expect(plan(snap({ positions: [closing({ requestRun: 5n, deadline: BigInt(NOW - 1) })] }), cfg).map((a) => a.kind)).not.toContain("executePerp");
    const retired = plan(snap({ positions: [closing({ requestRun: 5n })] }, [slot(1, { status: 3 })]), cfg);
    expect(retired.find((a) => a.kind === "executePerp")?.reason).toBe("trend retired");
  });

  test("a pending open whose slot holds another trend now is executed (the program refunds it); a pending close there is left alone", () => {
    const relisted = [slot(2)];
    const open = plan(snap({ positions: [position({ requestRun: 5n })] }, relisted), cfg).find((a) => a.kind === "executePerp");
    expect(open?.reason).toBe("its trend's slot holds another trend");
    expect(plan(snap({ positions: [position({ state: 2, qty: 1n, requestRun: 5n })] }, relisted), cfg).map((a) => a.kind)).not.toContain("executePerp");
  });

  test("a series settles from its held settlement or a retirement; a trend holding 32 unsettled series opens nothing", () => {
    const entry = (expiry: bigint, state: number, refs: number) => ({ expiry, value: 45_000_000n, state, held: 1, pad: new Uint8Array(2), refs });
    const series = { address: A("ser"), data: { id: 9n, market: NONE, expiry: BigInt(NOW - 100), outcome: 0, slot: 0, trendNumber: 1, openingIndex: 40_000_000n } as tredio.Series };
    const store = (entries: ReturnType<typeof entry>[]) => [...entries, ...new Array(32 - entries.length).fill(entry(0n, 0, 0))];
    const settle = (s: tredio.Slot) => plan(snap({ series: [series] }, [s]), cfg).find((a) => a.kind === "settleSeries")?.reason;
    // Stored anywhere in the set, not only between a ring's head and length.
    expect(settle(slot(1, { settled: store([entry(1n, 1, 0), entry(BigInt(NOW - 100), 1, 1)]) }))).toBe("settlement captured");
    expect(settle(slot(1, { settled: store([entry(BigInt(NOW - 100), 2, 1)]) }))).toBeUndefined();
    expect(settle(slot(1, { status: 3, statusSince: BigInt(NOW - 200) }))).toBe("settlement captured");
    const full = slot(1, { settled: store(Array.from({ length: 32 }, (_, i) => entry(BigInt(NOW - 1_000 - i), 1, 1))) });
    expect(plan(snap({}, [full]), cfg).map((a) => a.kind)).not.toContain("openSeries");
    expect(plan(snap({}, [slot(1)]), { ...cfg, windows: [600, 86_400] }).filter((a) => a.kind === "openSeries").length).toBe(2);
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

  test("orders the index left more than 0.25 USDC behind are pruned in open markets", () => {
    // Trend 1 sits in slot 0 at 40 points, the series opened at 40: Up is worth about 0.50.
    const series = { address: A("ser"), data: { id: 3n, market: A("mkt"), expiry: BigInt(NOW + 3_600), outcome: 0, slot: 0, trendNumber: 1, openingIndex: 40_000_000n } as tredio.Series };
    const order = (tick: number, seq: bigint) => ({ size: 1_000_000n, seq, tick, seat: 0, pad: new Uint8Array(4) });
    const books = [[order(100, 1n), order(450, 2n)], [order(900, 3n)], [], []].map((b) => [...b, ...new Array(128 - b.length).fill(order(0, 0n))]);
    const m = { len: [2, 1, 0, 0], books, seats: [], fees: 0n } as unknown as tredio.Market;
    const prunes = plan(snap({ series: [series], liveMarkets: new Map([[3n, m]]) }), cfg).filter((a) => a.kind === "pruneOrder");
    // The Up bid at 0.10 and the Up ask at 0.90 are out of the band; the bid at 0.45 stays.
    expect(prunes.map((a) => [a.args.side, a.args.dir, a.args.seq])).toEqual([
      [0, 0, 1n],
      [0, 1, 3n],
    ]);
    // A stale index prunes nothing (the program would refuse).
    expect(plan(snap({ series: [series], liveMarkets: new Map([[3n, m]]) }, [slot(1, { updatedAt: BigInt(NOW - 1000) })]), cfg).filter((a) => a.kind === "pruneOrder")).toEqual([]);
  });

  test("once the pool is extended, positions from before its aggregates are registered, then the slot is reconciled", () => {
    const side = (qty: bigint) => ({ qty, entry: 0n, owed: 0n, synced: 0n, count: qty > 0n ? 1n : 0n });
    const ext = (agg: { long: bigint; reconciled: number }) => ({
      insurance: 0n,
      deficit: 0n,
      rules: 0n,
      insuranceFeeBps: 0n,
      since: BigInt(NOW - 100),
      epoch: 1n,
      sinceNumber: 2n,
      counted: 0n,
      haircuts: 0n,
      slots: [{ trendNumber: 1, reconciled: agg.reconciled, long: side(agg.long), short: side(0n) }, ...Array.from({ length: 63 }, () => ({ trendNumber: 0, reconciled: 0, long: side(0n), short: side(0n) }))],
    });
    const market = { address: A("pm"), data: { trendNumber: 1, longQty: 5n, shortQty: 0n, cumLong: 0n, cumShort: 0n, lastTime: 0n, lastMark: 40_000_000n, bump: 1 } as tredio.PerpMarket };
    const old = position({ state: 1, qty: 5n, openedAt: BigInt(NOW - 500) });
    const kinds = (s: Snapshot) => plan(s, cfg).filter((a) => a.kind === "registerPosition" || a.kind === "reconcilePerps").map((a) => a.kind);
    // No extension: nothing to count.
    expect(kinds(snap({ positions: [old], perpMarkets: [market] }))).toEqual([]);
    // Not counted yet: registered; counted in an earlier epoch: registered again.
    expect(kinds(snap({ positions: [old], perpMarkets: [market], poolExt: ext({ long: 0n, reconciled: 0 }) }))).toEqual(["registerPosition"]);
    expect(kinds(snap({ positions: [old], perpMarkets: [market], poolExt: ext({ long: 0n, reconciled: 0 }), legacy: new Map([[old.address, 0n]]) }))).toEqual(["registerPosition"]);
    // Counted in this epoch: the slot's counted contracts match its market, so it is reconciled, once.
    const counted = { positions: [old], perpMarkets: [market], legacy: new Map([[old.address, 1n]]) };
    expect(kinds(snap({ ...counted, poolExt: ext({ long: 5n, reconciled: 0 }) }))).toEqual(["reconcilePerps"]);
    expect(kinds(snap({ ...counted, poolExt: ext({ long: 5n, reconciled: 1 }) }))).toEqual([]);
    // A position filled after the aggregates began is counted at its fill.
    const fresh = position({ state: 1, qty: 5n, openedAt: BigInt(NOW - 50) });
    expect(kinds(snap({ positions: [fresh], perpMarkets: [market], poolExt: ext({ long: 5n, reconciled: 0 }) }))).toEqual(["reconcilePerps"]);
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
