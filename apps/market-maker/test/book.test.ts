import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { bestOf, bestOther, BUY, ladderOf, ordersOf, SELL, seatOf, SIDE_DOWN, SIDE_UP } from "../src/book";

const ME = "Me11111111111111111111111111111111111111111" as Address;
const THEM = "Them1111111111111111111111111111111111111111" as Address;
const FREE = "11111111111111111111111111111111" as Address;
const seat = (owner: Address) => ({ owner, usdc: 0n, up: 0n, down: 0n, orders: 0, pad: 0 });
const order = (tick: number, size: number, seq: number, s: number) => ({ tick, size: BigInt(size), seq: BigInt(seq), seat: s, pad: new Uint8Array(4) });
const empty = () => Array.from({ length: 3 }, () => order(0, 0, 0, 0));

describe("reading a market", () => {
  // Bids ascend and asks descend, so the best order is last; entries past len are stale.
  const books = [empty(), empty(), empty(), empty()];
  books[0] = [order(500, 10_000, 1, 1), order(550, 20_000, 2, 0), order(999, 1, 99, 1)];
  books[1] = [order(700, 5_000, 3, 0), order(650, 7_000, 4, 1), order(1, 1, 98, 1)];
  books[3] = [order(450, 3_000, 5, 1), order(1, 1, 97, 1), order(1, 1, 96, 1)];
  const m = { seats: [seat(THEM), seat(ME), seat(FREE)], books, len: [2, 2, 0, 1] };

  test("finds the seat and only its live orders", () => {
    expect(seatOf(m, ME)).toBe(1);
    expect(seatOf(m, "Nobody111111111111111111111111111111111111" as Address)).toBe(-1);
    const mine = ordersOf(m, 1);
    expect(mine.map((o) => o.seq)).toEqual([1n, 4n, 5n]);
    expect(mine.find((o) => o.seq === 5n)).toMatchObject({ side: SIDE_DOWN, dir: SELL, tick: 450 });
    expect(ordersOf(m, -1)).toEqual([]);
  });

  test("builds ladders best first and reads the best order", () => {
    const l = ladderOf(ordersOf(m, 1), SIDE_UP);
    expect(l.bids).toEqual([{ tick: 500, size: 10_000n }]);
    expect(l.asks).toEqual([{ tick: 650, size: 7_000n }]);
    expect(bestOf(m, SIDE_UP, BUY)).toEqual({ tick: 550, size: 20_000n, seat: 0 });
    expect(bestOf(m, SIDE_UP, SELL)).toEqual({ tick: 650, size: 7_000n, seat: 1 });
    expect(bestOf(m, SIDE_DOWN, BUY)).toBeNull();
    // Up asks: seat 1's 650 is best; the best of everyone else is seat 0's 700.
    expect(bestOther(m, SIDE_UP, SELL, 1)).toBe(700);
    expect(bestOther(m, SIDE_UP, BUY, 1)).toBe(550);
    expect(bestOther(m, SIDE_DOWN, SELL, 1)).toBeNull();
  });
});
