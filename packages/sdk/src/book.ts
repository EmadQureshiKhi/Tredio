// A market's maker seats as `place` reads them. A seat stays taken while it holds resting orders;
// when every seat is taken, a rest that locks more than the seat whose resting orders lock the
// least takes that seat (its orders are cancelled and all it held goes back to its owner), but only
// if the place names that seat's owner: its trading account and its position, as remaining accounts.
import { AccountRole, type Address, type Instruction } from "@solana/kit";
import { pdas } from "./pdas";
import type * as tredio from "./generated/tredio";

const NONE = "11111111111111111111111111111111";
/** A lot is 0.001 token; a tick is 0.001 USDC per token. */
const LOT = 1_000n;

type MarketSeats = Pick<tredio.Market, "seats" | "books" | "len">;

/** What a resting order locks by the program's measure (`cost`): its size at its tick, in USDC units. */
export const orderLock = (size: bigint, tick: number): bigint => (size / LOT) * BigInt(tick);

/** What each seat's resting orders lock, by seat index (the program's `seat_locks`). */
export function seatLocks(m: MarketSeats): bigint[] {
  const locks = m.seats.map(() => 0n);
  for (let b = 0; b < 4; b++) {
    for (const o of (m.books[b] ?? []).slice(0, m.len[b] ?? 0)) locks[o.seat] = (locks[o.seat] ?? 0n) + orderLock(o.size, o.tick);
  }
  return locks;
}

/**
 * The seat a rest by `account` would take: when every seat is taken and `account` holds none, the
 * owner of the first seat whose resting orders lock the least, with that lock (a rest must lock
 * more to take it). Null while a seat is free or `account` already has one.
 */
export function seatToTake(m: MarketSeats, account: Address): { owner: Address; lock: bigint } | null {
  if (m.seats.some((s) => s.owner === NONE || s.owner === account)) return null;
  const locks = seatLocks(m);
  let best = 0;
  for (let i = 1; i < locks.length; i++) if (locks[i]! < locks[best]!) best = i;
  return { owner: m.seats[best]!.owner, lock: locks[best]! };
}

/**
 * The remaining accounts a `place` by `account` passes so its rest may take the weakest seat when
 * every seat is taken (the seat's owner's trading account and position in the series, writable);
 * none while a seat is free. Passing them when they are not needed costs nothing: the program uses
 * them only to take a seat.
 */
export async function seatTakingAccounts(m: MarketSeats, account: Address, seriesId: bigint): Promise<Array<{ address: Address; role: AccountRole }>> {
  const seat = seatToTake(m, account);
  if (!seat) return [];
  return [
    { address: seat.owner, role: AccountRole.WRITABLE },
    { address: await pdas.position(seat.owner, seriesId), role: AccountRole.WRITABLE },
  ];
}

/** An instruction with `extra` accounts appended after its own (a place with the seat it may take). */
export function withRemainingAccounts<T extends Instruction>(ix: T, extra: ReadonlyArray<{ address: Address; role: AccountRole }>): T {
  return extra.length ? { ...ix, accounts: [...(ix.accounts ?? []), ...extra] } : ix;
}
