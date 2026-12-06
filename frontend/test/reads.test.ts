import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { Address } from "@solana/kit";
import { pdas, tredio } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "@/lib/config";

/**
 * The portfolio reads every live trend's series. On the public endpoint, which limits each address,
 * one or two calls per trend made a page take over a minute to show its Up and Down tokens; these
 * check that the reads are batched, so the number of calls does not grow with the number of trends.
 */

const accounts = new Map<string, Uint8Array>();
const calls = { getAccountInfo: 0, getMultipleAccounts: 0 };
const encoded = (data: Uint8Array | undefined) =>
  data ? { data: [Buffer.from(data).toString("base64"), "base64"], executable: false, lamports: 1_000_000n, owner: DEPLOYMENT.programs.tredio, space: BigInt(data.length), rentEpoch: 0n } : null;
const fakeRpc = {
  getAccountInfo: (address: Address) => ({
    send: async () => {
      calls.getAccountInfo++;
      await Promise.resolve();
      return { context: { slot: 1n }, value: encoded(accounts.get(address)) };
    },
  }),
  getMultipleAccounts: (addresses: readonly Address[]) => ({
    send: async () => {
      calls.getMultipleAccounts++;
      if (addresses.length > 100) throw new Error("more than 100 addresses in one call");
      return { context: { slot: 1n }, value: addresses.map((a) => encoded(accounts.get(a))) };
    },
  }),
};
mock.module("@/lib/solana/rpc", () => ({ rpc: fakeRpc, COMMITMENT: { commitment: "confirmed" }, isRateLimited: () => false }));
const { readConfig, readSeriesOfTrends, readTrendSeries } = await import("@/lib/trade/reads");

const NONE = "11111111111111111111111111111111" as Address;
const TEST_WINDOW = 900;

/** The program's config, with the short test window on, and two series heads per trend (the 7-day window has none). */
async function chain(trends: number) {
  accounts.clear();
  accounts.set(
    DEPLOYMENT.accounts.config,
    tredio.getConfigEncoder().encode({
      admin: NONE, usdcMint: NONE, vault: NONE, treasury: NONE, registry: NONE, sponsor: NONE, ticketSigner: NONE,
      rpIdHash: new Uint8Array(32), paused: 0, nextSeries: 1_000n, testWindow: BigInt(TEST_WINDOW), takerFeeBps: 20, fees: 0n, bump: 0, vaultBump: 0,
    }) as Uint8Array,
  );
  let id = 1n;
  for (let n = 1; n <= trends; n++) {
    for (const window of [TEST_WINDOW, 86_400]) {
      const series = id++;
      accounts.set(await pdas.head(n, window), tredio.getSeriesHeadEncoder().encode({ trendNumber: n, window: BigInt(window), latest: series, latestExpiry: 2_000_000_000n, count: 1, bump: 0 }) as Uint8Array);
      accounts.set(
        await pdas.series(series),
        tredio.getSeriesEncoder().encode({
          id: series, trendNumber: n, slot: n, window: BigInt(window), number: 1, openedAt: 1_000n, expiry: 2_000_000_000n, openingIndex: 50_000_000n, settlementIndex: 0n,
          outcome: 0, upMint: NONE, downMint: NONE, market: NONE, upSupply: 0n, downSupply: 0n, backing: 0n, bump: 0,
        }) as Uint8Array,
      );
    }
  }
}

describe("batched reads", () => {
  beforeEach(() => {
    calls.getAccountInfo = 0;
    calls.getMultipleAccounts = 0;
  });

  test("callers that ask for the config at once share one read", async () => {
    await chain(1);
    const all = await Promise.all(Array.from({ length: 24 }, () => readConfig()));
    expect(all.every((c) => c.testWindow === BigInt(TEST_WINDOW))).toBe(true);
    expect(calls.getAccountInfo).toBe(1);
  });

  test("every trend's series come in two calls, however many trends there are", async () => {
    await chain(30);
    const few = await readSeriesOfTrends([1, 2, 3, 4, 5]);
    const fewCalls = calls.getMultipleAccounts;
    calls.getMultipleAccounts = 0;
    const many = await readSeriesOfTrends(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(fewCalls).toBe(2);
    expect(calls.getMultipleAccounts).toBe(2);
    expect(few.size).toBe(5);
    expect(many.size).toBe(30);
    // Each trend's list is its own series, shortest window first.
    for (const [n, list] of many) {
      expect(list.map((s) => s.trendNumber)).toEqual([n, n]);
      expect(list.map((s) => s.window)).toEqual([TEST_WINDOW, 86_400]);
    }
  });

  test("past 100 heads the reads go in chunks of 100, not one per trend", async () => {
    await chain(40);
    const got = await readSeriesOfTrends(Array.from({ length: 40 }, (_, i) => i + 1));
    // 120 heads (three windows each) in two chunks, then 80 series in one.
    expect(calls.getMultipleAccounts).toBe(3);
    expect([...got.values()].flat().length).toBe(80);
  });

  test("one trend's series read as before", async () => {
    await chain(3);
    const list = await readTrendSeries(2);
    expect(list.map((s) => [s.trendNumber, s.window])).toEqual([
      [2, TEST_WINDOW],
      [2, 86_400],
    ]);
    expect(await readTrendSeries(99)).toEqual([]);
  });
});
