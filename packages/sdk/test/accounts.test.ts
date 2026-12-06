import { describe, expect, test } from "bun:test";
import { type Address, getBase64Decoder } from "@solana/kit";
import { everyProgramAccount, tredio } from "../src";

const b64 = getBase64Decoder();
const earner = (owner: string, claimable: bigint) =>
  new Uint8Array(tredio.getEarnerEncoder().encode({ owner: owner as Address, claimable, earned: claimable, bump: 255 }));
const A = "11111111111111111111111111111112" as Address;
const B = "11111111111111111111111111111113" as Address;
const C = "11111111111111111111111111111114" as Address;
const D = "11111111111111111111111111111115" as Address;

/** An RPC whose program scans answer `answers` in turn (addresses only) and whose reads return `state`. */
function fakeRpc(answers: Address[][], state: Map<Address, Uint8Array>) {
  let n = 0;
  return {
    getProgramAccounts: () => ({ send: async () => (answers[Math.min(n++, answers.length - 1)] ?? []).map((pubkey) => ({ pubkey, account: { data: ["", "base64"] } })) }),
    getMultipleAccounts: (addresses: Address[]) => ({ send: async () => ({ value: addresses.map((a) => (state.has(a) ? { data: [b64.decode(state.get(a)!), "base64"] } : null)) }) }),
  } as never;
}

describe("everyProgramAccount", () => {
  test("merges scans that each left an account out, reads them once more, and sets aside other sizes and closed accounts", async () => {
    const state = new Map<Address, Uint8Array>([
      [A, earner(A, 1n)],
      [B, earner(B, 2n)],
      [C, earner(C, 3n).slice(0, 40)], // an older, shorter layout
    ]);
    // The first scan misses B, the second misses A; D was closed after the scans.
    const rpc = fakeRpc([[A, C, D], [B, C]], state);
    const { accounts, other } = await everyProgramAccount([rpc, rpc], tredio.EARNER_DISCRIMINATOR, tredio.getEarnerDecoder(), { scans: 1 });
    expect(accounts.map((a) => [a.address, a.data.claimable])).toEqual([
      [A, 1n],
      [B, 2n],
    ]);
    expect(other).toEqual([{ address: C, size: 40 }]);
  });

  test("an account of another type at a scanned address is not counted", async () => {
    const wrong = earner(A, 5n);
    wrong[0] ^= 1;
    const rpc = fakeRpc([[A]], new Map([[A, wrong]]));
    expect((await everyProgramAccount([rpc], tredio.EARNER_DISCRIMINATOR, tredio.getEarnerDecoder())).accounts).toEqual([]);
  });
});
