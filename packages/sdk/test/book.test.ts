import { describe, expect, test } from "bun:test";
import { AccountRole, type Address, getAddressDecoder } from "@solana/kit";
import { LEGACY_HOLD, liveSettlements, pdas, SETTLED_LEN, seatLocks, seatTakingAccounts, seatToTake, settlementOf, SLOT_REUSE_AFTER, slotFree, type tredio, withRemainingAccounts } from "../src";

const NONE = "11111111111111111111111111111111" as Address;
const owner = (i: number) => getAddressDecoder().decode(new Uint8Array(32).fill(i + 1));
const order = (seat: number, tick: number, size: bigint) => ({ size, seq: 0n, tick, seat, pad: new Uint8Array(4) });

/** A market whose 128 seats are all taken, seat i's one bid locking 0.30 USDC, seat 7's 0.10. */
function fullMarket(): Pick<tredio.Market, "seats" | "books" | "len"> {
  const seats = Array.from({ length: 128 }, (_, i) => ({ owner: owner(i), usdc: 0n, up: 0n, down: 0n, orders: 1, pad: 0 }));
  const bids = Array.from({ length: 128 }, (_, i) => order(i, i === 7 ? 100 : 300, 1_000_000n));
  const empty = Array.from({ length: 128 }, () => order(0, 0, 0n));
  return { seats, books: [bids, empty, empty, empty], len: [128, 0, 0, 0] };
}

describe("maker seats", () => {
  test("locks are each resting order's size at its tick, summed per seat", () => {
    const m = fullMarket();
    expect(seatLocks(m)[0]).toBe(300_000n);
    expect(seatLocks(m)[7]).toBe(100_000n);
  });

  test("with every seat taken, a newcomer may take the weakest; a seated maker or a free seat needs nothing", async () => {
    const m = fullMarket();
    const newcomer = owner(200);
    expect(seatToTake(m, newcomer)).toEqual({ owner: owner(7), lock: 100_000n });
    expect(seatToTake(m, owner(3))).toBeNull();
    const accounts = await seatTakingAccounts(m, newcomer, 5n);
    expect(accounts).toEqual([
      { address: owner(7), role: AccountRole.WRITABLE },
      { address: await pdas.position(owner(7), 5n), role: AccountRole.WRITABLE },
    ]);
    const ix = withRemainingAccounts({ programAddress: NONE, accounts: [{ address: newcomer, role: AccountRole.READONLY }] }, accounts);
    expect(ix.accounts!.length).toBe(3);
    m.seats[100]!.owner = NONE;
    expect(seatToTake(m, newcomer)).toBeNull();
  });
});

const entry = (expiry: number, state: number, held: number, refs: number, value = 0n): tredio.Settled => ({ expiry: BigInt(expiry), value, state, held, pad: new Uint8Array(2), refs });

function slot(settled: tredio.Settled[], extra: Partial<tredio.Slot> = {}): tredio.Slot {
  const store = [...settled, ...Array.from({ length: SETTLED_LEN - settled.length }, () => entry(0, 0, 0, 0))];
  return { status: 1, statusSince: 0n, index: 40_000_000n, pendingCount: 0, settled: store, ...extra } as unknown as tredio.Slot;
}

describe("held settlements", () => {
  test("a stored value settles its series; a retired trend's final index settles expiries from its retirement on", () => {
    const s = slot([entry(1_000, 1, 1, 1, 45_000_000n), entry(2_000, 2, 1, 1)]);
    expect(settlementOf(s, 1_000)).toEqual({ finalized: true, value: 45_000_000n });
    expect(settlementOf(s, 2_000).finalized).toBe(false);
    const retired = slot([], { status: 3, statusSince: 5_000n });
    expect(settlementOf(retired, 4_999).finalized).toBe(false);
    expect(settlementOf(retired, 5_000)).toEqual({ finalized: true, value: 40_000_000n });
  });

  test("an entry is held while one of its series has not settled, or for nine days when stored before the count", () => {
    const s = slot([entry(1_000, 1, 1, 2), entry(1_100, 1, 1, 0), entry(1_200, 1, 0, 0)], { pendingCount: 3 });
    expect(liveSettlements(s, 1_300)).toBe(3 + 2);
    expect(liveSettlements(s, 1_200 + LEGACY_HOLD)).toBe(3 + 1);
  });

  test("a retired slot is listed again only once its series settled", () => {
    const since = 1_000;
    const waiting = slot([entry(9_000, 1, 1, 1)], { status: 3, statusSince: BigInt(since) });
    expect(slotFree(waiting, since + SLOT_REUSE_AFTER)).toBe(false);
    const settled = slot([entry(9_000, 1, 1, 0)], { status: 3, statusSince: BigInt(since) });
    expect(slotFree(settled, since + SLOT_REUSE_AFTER - 1)).toBe(false);
    expect(slotFree(settled, since + SLOT_REUSE_AFTER)).toBe(true);
    expect(slotFree(slot([], { status: 0 }), 0)).toBe(true);
  });
});
