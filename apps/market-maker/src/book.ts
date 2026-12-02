// Reading a market account: a trading account's seat and its resting orders. The market is the only
// record of what rests, so nothing about orders is kept anywhere else.
import type { Address } from "@solana/kit";
import type { tredio } from "@tredio/sdk";
import type { Ladder, Level } from "./quote";

export const SIDE_UP = 0;
export const SIDE_DOWN = 1;
export const BUY = 0;
export const SELL = 1;
export const GTC = 0;
export const POST_ONLY = 1;
export const IOC = 2;

export type Side = typeof SIDE_UP | typeof SIDE_DOWN;
export type Dir = typeof BUY | typeof SELL;

export interface RestingOrder {
  side: Side;
  dir: Dir;
  tick: number;
  size: bigint;
  seq: bigint;
}

type MarketLike = Pick<tredio.Market, "seats" | "books" | "len">;

/** The seat index of `owner` in the market, or -1. */
export function seatOf(m: Pick<tredio.Market, "seats">, owner: Address): number {
  return m.seats.findIndex((s) => s.owner === owner);
}

/** Book index: 0 Up bids, 1 Up asks, 2 Down bids, 3 Down asks. */
export const bookOf = (side: Side, dir: Dir) => side * 2 + (dir === BUY ? 0 : 1);

/** Every resting order of a seat (only the first `len` entries of a book are live). */
export function ordersOf(m: MarketLike, seat: number): RestingOrder[] {
  if (seat < 0) return [];
  const out: RestingOrder[] = [];
  for (let b = 0; b < 4; b++) {
    const n = m.len[b] ?? 0;
    const book = m.books[b] ?? [];
    for (let i = 0; i < n; i++) {
      const o = book[i]!;
      if (o.seat === seat) out.push({ side: (b >> 1) as Side, dir: (b % 2 === 0 ? BUY : SELL) as Dir, tick: o.tick, size: o.size, seq: o.seq });
    }
  }
  return out;
}

/** A side's orders as a ladder, best first. */
export function ladderOf(orders: readonly RestingOrder[], side: Side): Ladder {
  const level = (o: RestingOrder): Level => ({ tick: o.tick, size: o.size });
  const mine = orders.filter((o) => o.side === side);
  return {
    bids: mine.filter((o) => o.dir === BUY).sort((a, b) => b.tick - a.tick).map(level),
    asks: mine.filter((o) => o.dir === SELL).sort((a, b) => a.tick - b.tick).map(level),
  };
}

/** The best resting order of a book (the last live entry), or null. */
export function bestOf(m: MarketLike, side: Side, dir: Dir): { tick: number; size: bigint; seat: number } | null {
  const b = bookOf(side, dir);
  const n = m.len[b] ?? 0;
  const o = n > 0 ? m.books[b]?.[n - 1] : undefined;
  return o ? { tick: o.tick, size: o.size, seat: o.seat } : null;
}

/** The best price among other seats' orders in a book, or null. */
export function bestOther(m: MarketLike, side: Side, dir: Dir, seat: number): number | null {
  const b = bookOf(side, dir);
  const n = m.len[b] ?? 0;
  const book = m.books[b] ?? [];
  // The best order is last; walk back past this seat's own orders.
  for (let i = n - 1; i >= 0; i--) if (book[i]!.seat !== seat) return book[i]!.tick;
  return null;
}
