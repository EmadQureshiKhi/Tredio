import { describe, expect, test } from "bun:test";
import { type Address, generateKeyPairSigner, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { pdas, tredio } from "@tredio/sdk";
import { ChainReader, NO_SURFACER } from "../src/chain";
import { loadDeployment } from "../src/deployment";

/**
 * The reader against a fake RPC that serves real account bytes (encoded with the SDK's own
 * encoders), so decoding, the registry's slots and history ring, the Trend accounts and the cache
 * are all exercised without a network.
 */

const deployment = loadDeployment("devnet");
const surfacer = (await generateKeyPairSigner()).address;
const hash = (b: number) => new Uint8Array(32).fill(b);

function slotArgs(o: { number: number; status: number; index: number; history?: Array<[number, number]> }) {
  const history = Array.from({ length: 96 }, () => ({ at: 0n, index: 0n, run: 0n }));
  // A ring whose head is not 0: the oldest checkpoint sits at 94.
  const pts = o.history ?? [];
  pts.forEach(([at, points], k) => (history[(94 + k) % 96] = { at: BigInt(at), index: BigInt(points * 1e6), run: BigInt(at) }));
  return {
    createdAt: 1_000n,
    updatedAt: BigInt(pts.at(-1)?.[0] ?? 2_000),
    statusSince: 1_000n,
    belowFloorSince: 0n,
    index: BigInt(o.index * 1e6),
    raw: BigInt(o.index * 1e6),
    peak: 70_000_000n,
    number: o.number,
    status: o.status,
    assetClass: 6,
    historyHead: 94,
    historyLen: pts.length,
    pendingCount: 0,
    settledHead: 0,
    settledLen: 0,
    pad: new Uint8Array(5),
    pending: Array.from({ length: 64 }, () => 0n),
    settled: Array.from({ length: 32 }, () => ({ expiry: 0n, value: 0n, state: 0, held: 0, pad: new Uint8Array(2), refs: 0 })),
    history,
  };
}

function fakeRpc() {
  const state = { index: 50, reads: 0, fail: false, gate: Promise.resolve(), listingReads: 0 };
  const registryBytes = () => {
    const slots = Array.from({ length: 64 }, () => slotArgs({ number: 0, status: 0, index: 0 }));
    slots[0] = slotArgs({ number: 1, status: 1, index: state.index, history: [[1_500, 40], [2_000, state.index]] });
    return tredio.getRegistryEncoder().encode({
      signers: Array.from({ length: 8 }, () => NO_SURFACER as Address),
      lastRunId: 7n,
      nextNumber: 3,
      signerCount: 0,
      threshold: 3,
      pad: new Uint8Array(2),
      params: { stalenessLimit: 900, maxMoveBps: 5000, attentionFloor: 5_000_000, coolingWindow: 3600, retireWindow: 7200, staleRetireWindow: 21_600, settlementTolerance: 900, maxReportAge: 600, maxFutureSkew: 60 },
      slots,
    });
  };
  const trendBytes = (number: number) =>
    tredio.getTrendEncoder().encode({
      number,
      slot: 0,
      assetClass: 6,
      identifier: number === 1 ? "topic:world-cup" : "topic:old-news",
      surfacer: number === 1 ? surfacer : (NO_SURFACER as Address),
      reviewRequestHash: number === 1 ? hash(1) : hash(0),
      reviewResponseHash: number === 1 ? hash(2) : hash(0),
      asset: new Uint8Array(16),
      createdAt: 900n,
      bump: 255,
    });
  const account = (data: ArrayLike<number>) => ({ data: [Buffer.from(Uint8Array.from(data)).toString("base64"), "base64"], executable: false, lamports: 1n, owner: deployment.programs.tredio, space: BigInt(data.length), rentEpoch: 0n });
  const trendAddresses = Promise.all([1, 2].map((n) => pdas.trend(n)));
  const rpc = {
    getAccountInfo: () => ({
      send: async () => {
        await state.gate;
        if (state.fail) throw new Error("HTTP error (429)");
        state.reads++;
        return { context: { slot: 1n }, value: account(registryBytes()) };
      },
    }),
    getMultipleAccounts: (addresses: Address[]) => ({
      send: async () => {
        state.listingReads++;
        const known = await trendAddresses;
        return { context: { slot: 1n }, value: addresses.map((a) => (known.indexOf(a) >= 0 ? account(trendBytes(known.indexOf(a) + 1)) : null)) };
      },
    }),
  } as unknown as Rpc<SolanaRpcApi>;
  return { rpc, state };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("ChainReader", () => {
  test("reads the registry's slots with each listing, and the older listings as retired", async () => {
    const { rpc } = fakeRpc();
    const r = new ChainReader(deployment, { rpc });
    r.lastKnown = async (ids) => new Map(ids.map((id) => [id, { at: 1_200, points: 12.5, peak: 33 }]));
    const [live, old] = await r.trends();
    expect(live).toMatchObject({
      id: "topic:world-cup",
      number: 1,
      slot: 0,
      status: "Active",
      index: 50,
      peakIndex: 70,
      // The slot's `created_at`, its listing's observation time: the listing time that decides the trend's scale.
      createdAt: 1_000,
      updatedAt: 2_000,
      surfacer,
      reviewRequestHash: "01".repeat(32),
      reviewResponseHash: "02".repeat(32),
      asset: null,
    });
    expect(old).toMatchObject({ id: "topic:old-news", number: 2, slot: null, status: "Retired", index: 12.5, peakIndex: 33, surfacer: null, reviewRequestHash: null });
    // The slot's history ring, oldest first, across the wrap.
    expect(await r.checkpoints("topic:world-cup")).toEqual([
      { at: 1_500, points: 40, run: 1_500 },
      { at: 2_000, points: 50, run: 2_000 },
    ]);
    const state = await r.registryState();
    expect(state).toMatchObject({ lastRunId: 7n, threshold: 3, signers: [] });
    expect(state.params.staleRetireWindow).toBe(21_600);
  });

  test("serves a stale snapshot at once and refreshes it behind the request; listings are read once", async () => {
    const { rpc, state } = fakeRpc();
    const r = new ChainReader(deployment, { rpc }, 10, 60_000);
    expect((await r.trends())[0]!.index).toBe(50);
    await sleep(20);
    state.index = 52;
    let release!: () => void;
    state.gate = new Promise((resolve) => (release = resolve));
    // The RPC hangs, yet the stale answer comes back immediately.
    expect((await r.trends())[0]!.index).toBe(50);
    release();
    await sleep(5);
    expect((await r.trends())[0]!.index).toBe(52);
    expect(state.reads).toBe(2);
    expect(state.listingReads).toBe(1);
  });

  test("keeps the snapshot when a refresh fails and waits once it is too old", async () => {
    const { rpc, state } = fakeRpc();
    // A clock of its own: under a loaded test run a real 20 ms sleep can take longer than the 40 ms limit.
    let t = 1_000_000;
    const r = new ChainReader(deployment, { rpc, now: () => t }, 10, 40);
    await r.trends();
    t += 20;
    state.fail = true;
    expect((await r.trends())[0]!.index).toBe(50);
    t += 40;
    await expect(r.trends()).rejects.toThrow("429");
    state.fail = false;
    expect((await r.trends())[0]!.index).toBe(50);
  });

  test("shares one registry read between concurrent callers", async () => {
    const { rpc, state } = fakeRpc();
    const r = new ChainReader(deployment, { rpc }, 10_000, 60_000);
    await Promise.all([r.trends(), r.trends(), r.lastRunId()]);
    expect(state.reads).toBe(1);
    expect(await r.lastRunId()).toBe(7n);
  });
});
