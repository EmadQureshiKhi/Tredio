import { describe, expect, test } from "bun:test";
import { type Address, getBase64Decoder } from "@solana/kit";
import { tredio } from "@tredio/sdk";
import { Remembered } from "../src/snapshot";

const b64 = getBase64Decoder();
const A = "11111111111111111111111111111112" as Address;
const B = "11111111111111111111111111111113" as Address;
const earner = (owner: Address, claimable: bigint) => tredio.getEarnerDecoder().decode(tredio.getEarnerEncoder().encode({ owner, claimable, earned: 0n, bump: 1 }));
const bytes = (owner: Address, claimable: bigint) => b64.decode(new Uint8Array(tredio.getEarnerEncoder().encode({ owner, claimable, earned: 0n, bump: 1 })));

describe("Remembered", () => {
  test("an account a scan leaves out is read directly until it is closed", async () => {
    const live = new Map<Address, string>([
      [A, bytes(A, 1n)],
      [B, bytes(B, 7n)],
    ]);
    let reads = 0;
    const rpc = { getMultipleAccounts: (xs: Address[]) => ({ send: async () => (reads++, { value: xs.map((x) => (live.has(x) ? { data: [live.get(x)!, "base64"] } : null)) }) }) } as never;
    const r = new Remembered();
    const d = tredio.getEarnerDecoder();
    expect(await r.complete("earners", rpc, d, [{ address: A, data: earner(A, 1n) }, { address: B, data: earner(B, 7n) }])).toHaveLength(2);
    expect(reads).toBe(0);
    // The next scan misses B: it is read directly, with its current data.
    const second = await r.complete("earners", rpc, d, [{ address: A, data: earner(A, 1n) }]);
    expect(second.map((x) => [x.address, x.data.claimable])).toEqual([
      [A, 1n],
      [B, 7n],
    ]);
    // Once B is closed it is dropped and forgotten.
    live.delete(B);
    expect((await r.complete("earners", rpc, d, [{ address: A, data: earner(A, 1n) }])).map((x) => x.address)).toEqual([A]);
    reads = 0;
    await r.complete("earners", rpc, d, [{ address: A, data: earner(A, 1n) }]);
    expect(reads).toBe(0);
  });
});
