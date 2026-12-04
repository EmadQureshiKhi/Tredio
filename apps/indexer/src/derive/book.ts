import type { Tx } from "../db";
import { dirName, keyOf, num, sideName, type TredioHandlers } from "./context";
import { addPosition, flow } from "./series";

/** Tokens move in lots of 0.001; a tick is 0.001 USDC per token. */
const LOT = 1_000n;
/** What `size` tokens cost at `tick` (the program's `cost`). */
export const cost = (size: bigint, tick: number | bigint) => (size / LOT) * BigInt(tick);

/** Adds to an account's seat in a series' market. */
async function addSeat(tx: Tx, series: bigint, owner: string, usdc: bigint, up: bigint, down: bigint, at: Date): Promise<void> {
  await tx`
    insert into seats (series, owner, usdc, up, down, updated_at) values (${num(series)}, ${owner}, ${num(usdc)}, ${num(up)}, ${num(down)}, ${at})
    on conflict (series, owner) do update set
      usdc = seats.usdc + excluded.usdc, up = seats.up + excluded.up, down = seats.down + excluded.down, updated_at = excluded.updated_at`;
}

const upDown = (side: number, amount: bigint): [bigint, bigint] => (side === 0 ? [amount, 0n] : [0n, amount]);

export const bookHandlers: TredioHandlers = {
  MarketListed: async (c, d) => {
    await c.tx`insert into book_markets (series, market, listed_at) values (${num(d.series)}, ${d.market}, ${c.at}) on conflict (series) do nothing`;
    await c.tx`update series set market = ${d.market} where id = ${num(d.series)}`;
  },

  MarketClosed: async (c, d) => {
    await c.tx`update book_markets set closed_at = ${c.at} where series = ${num(d.series)}`;
    await c.tx`update series set market = null where id = ${num(d.series)}`;
  },

  OrderPlaced: async (c, d) => {
    await c.tx`
      insert into book_orders (series, seq, owner, side, dir, tick, size, remaining, status, placed_at, updated_at, signature)
      values (${num(d.series)}, ${num(d.seq)}, ${d.owner}, ${sideName(d.side)}, ${dirName(d.dir)}, ${d.tick}, ${num(d.size)}, ${num(d.size)},
              'open', ${c.at}, ${c.at}, ${c.e.signature})
      on conflict (series, seq) do nothing`;
    // A sell locks its tokens out of the position; a buy locks USDC out of the account.
    if (d.dir === 1) await addPosition(c.tx, d.owner, d.series, ...upDown(d.side, -d.size), c.at);
  },

  Trade: async (c, d) => {
    const k = keyOf(c);
    const side = sideName(d.side);
    await c.tx`
      insert into book_trades (signature, log_index, series, side, taker_dir, maker_seq, maker, taker, tick, size, usdc, fee, at, slot)
      values (${k.signature}, ${k.log_index}, ${num(d.series)}, ${side}, ${dirName(d.takerDir)}, ${num(d.makerSeq)}, ${d.maker}, ${d.taker},
              ${d.tick}, ${num(d.size)}, ${num(d.usdc)}, ${num(d.fee)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
    await c.tx`
      update book_orders set remaining = remaining - ${num(d.size)}, status = case when remaining - ${num(d.size)} <= 0 then 'filled' else status end,
                             updated_at = ${c.at}
      where series = ${num(d.series)} and seq = ${num(d.makerSeq)}`;
    await c.tx.unsafe(
      `update book_markets set volume_usdc = volume_usdc + $1, trades = trades + 1, fees = fees + $2, ${d.side === 0 ? "last_tick_up" : "last_tick_down"} = $3
       where series = $4`,
      [num(d.usdc), num(d.fee), d.tick, num(d.series)],
    );
    const buy = d.takerDir === 0;
    // The taker settles against its own account and position; the maker's side lands in its seat.
    await addPosition(c.tx, d.taker, d.series, ...upDown(d.side, buy ? d.size : -d.size), c.at);
    if (buy) await addSeat(c.tx, d.series, d.maker, d.usdc, 0n, 0n, c.at);
    else await addSeat(c.tx, d.series, d.maker, 0n, ...upDown(d.side, d.size), c.at);
    await flow(c, 0, { account: d.taker, series: d.series, side, kind: "take", tokens: buy ? d.size : -d.size, usdc: buy ? -(d.usdc + d.fee) : d.usdc - d.fee, fee: d.fee });
    await flow(c, 1, { account: d.maker, series: d.series, side, kind: "fill", tokens: buy ? -d.size : d.size, usdc: buy ? d.usdc : -d.usdc });
  },

  OrderCancelled: async (c, d) => {
    const [order] = await c.tx<{ tick: number }[]>`
      update book_orders set status = 'cancelled', remaining = ${num(d.remaining)}, updated_at = ${c.at}
      where series = ${num(d.series)} and seq = ${num(d.seq)}
      returning tick`;
    const buy = d.dir === 0;
    switch (c.e.instruction) {
      case "Cancel":
        // The owner's cancel returns the lock to the account (USDC) or the position (tokens).
        if (!buy) await addPosition(c.tx, d.owner, d.series, ...upDown(d.side, d.remaining), c.at);
        return;
      case "Place":
      case "CancelExpired":
        // Self-trade prevention, a seat taken by another maker (SeatCollected then empties it into the
        // owner's account and position) and expiry clean-up return the lock to the owner's seat.
        if (!buy) return addSeat(c.tx, d.series, d.owner, 0n, ...upDown(d.side, d.remaining), c.at);
        if (order) return addSeat(c.tx, d.series, d.owner, cost(d.remaining, order.tick), 0n, 0n, c.at);
        c.log.warn("cancelled bid of an order the indexer never saw: its seat's USDC is not known", { signature: c.e.signature, series: num(d.series), seq: num(d.seq) });
        return;
      default:
        c.log.warn("order cancelled by an unexpected instruction: its lock is not followed", { signature: c.e.signature, instruction: c.e.instruction });
    }
  },

  OrderSkipped: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into book_skips (signature, log_index, series, owner, reason, unfilled, at, slot)
      values (${k.signature}, ${k.log_index}, ${num(d.series)}, ${d.owner}, ${d.reason}, ${num(d.unfilled)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
  },

  SeatCollected: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into seat_collections (signature, log_index, series, owner, usdc, up, down, at, slot)
      values (${k.signature}, ${k.log_index}, ${num(d.series)}, ${d.owner}, ${num(d.usdc)}, ${num(d.up)}, ${num(d.down)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
    // The program empties the seat into the account and position.
    await c.tx`
      insert into seats (series, owner, usdc, up, down, updated_at) values (${num(d.series)}, ${d.owner}, 0, 0, 0, ${c.at})
      on conflict (series, owner) do update set usdc = 0, up = 0, down = 0, updated_at = excluded.updated_at`;
    await addPosition(c.tx, d.owner, d.series, d.up, d.down, c.at);
  },

  FeesSwept: async (c, d) => {
    await c.tx`update book_markets set fees = 0, fees_swept = fees_swept + ${num(d.amount)} where series = ${num(d.series)}`;
  },
};
