import { describe, expect, test } from "bun:test";
import type { Address, KeyPairSigner } from "@solana/kit";
import { PAUSE } from "@tredio/sdk";
import { Engine, type EngineConfig } from "../src/engine";

const CFG = { quote: {}, maxSeries: 4, setsPerSeries: 50, maxBidUsdcPerSeries: 100, requoteTicks: 2, stopBeforeExpirySec: 120, collectMin: 1, recycleLookbackSec: 86_400 } as unknown as EngineConfig;
const A = "11111111111111111111111111111111" as Address;
const series = { address: A, data: { market: "So11111111111111111111111111111111111111112", outcome: 0, expiry: 2_000_000_000n, id: 7n } };

describe("engine", () => {
  test("while the book is paused it sends nothing and says why, keeping its last count of resting orders", async () => {
    const sent: string[] = [];
    const e = new Engine({} as never, {} as KeyPairSigner, A, A, CFG, () => {}, () => 1_000_000);
    Object.assign(e, {
      read: async () => ({ reg: { params: { stalenessLimit: 600n }, slots: [] }, series: [series], acct: { usdc: 0n }, paused: PAUSE.BOOK | PAUSE.SERIES }),
      sendAll: async (kind: string) => (sent.push(kind), true),
      lastCycle: { at: 0, listed: 1, quoted: 1, requotes: 0, openOrders: 8, idle: null },
    });
    await e.cycle();
    expect(sent).toEqual([]);
    expect(e.quotes).toEqual([]);
    expect(e.lastCycle).toMatchObject({ listed: 1, quoted: 0, openOrders: 8, idle: "the book is paused; quotes resume with it" });
  });
});
