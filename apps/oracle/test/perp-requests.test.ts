import { describe, expect, test } from "bun:test";
import { type Address, getAddressDecoder } from "@solana/kit";
import { tredio } from "@tredio/sdk";
import { PERP_FIELDS, parseWaiting, WAITING_STATES } from "../src/perp-requests";

const someone = getAddressDecoder().decode(new Uint8Array(32).fill(3)) as Address;

/** A PerpPosition as the program stores it, through the generated encoder. */
function position(trendNumber: number, state: number, deadline: bigint) {
  return new Uint8Array(
    tredio.getPerpPositionEncoder().encode({
      account: someone,
      seq: 7n,
      trendNumber,
      slot: 4,
      state,
      isLong: false,
      leverageBps: 20_000,
      acceptableIndex: 1n,
      requestRun: 99n,
      deadline,
      entryIndex: 0n,
      qty: 0n,
      margin: 20_000_000n,
      entryFunding: 0n,
      openedAt: 0n,
      rentPayer: someone,
      bump: 255,
    }),
  );
}

describe("waiting perp requests", () => {
  test("the offsets read the generated layout's trend number, state and deadline", () => {
    const bytes = position(17, 2, 1_796_250_000n);
    expect(bytes.length).toBe(tredio.getPerpPositionSize());
    expect(bytes[PERP_FIELDS.state]).toBe(2);
    expect(parseWaiting(bytes.slice(PERP_FIELDS.trendNumber, PERP_FIELDS.deadline + 8))).toEqual({ trendNumber: 17, deadline: 1_796_250_000 });
  });

  test("a request waits to open or to close", () => {
    expect([...WAITING_STATES]).toEqual([0, 2]);
  });
});
