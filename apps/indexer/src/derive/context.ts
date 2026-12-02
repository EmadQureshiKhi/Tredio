import type { Tx } from "../db";
import type { FaucetEventName, FaucetEvents, TredioEventName, TredioEvents } from "../decode";
import type { ChainEvent } from "../extract";
import type { Log } from "../log";

/** What a handler sees: the database transaction, the event, its transaction's other events. */
export interface Ctx {
  tx: Tx;
  e: ChainEvent;
  /** The block time (the slot's time when the cluster has none recorded). */
  at: Date;
  /** Every event of the same transaction and program, in log order (the event itself included). */
  siblings: ChainEvent[];
  log: Log;
}

export type Handler<D> = (c: Ctx, d: D) => Promise<void>;
export type TredioHandlers = { [N in TredioEventName]?: Handler<TredioEvents[N]> };
export type FaucetHandlers = { [N in FaucetEventName]?: Handler<FaucetEvents[N]> };

/** Unix seconds as a timestamp. */
export const secs = (s: bigint | number) => new Date(Number(s) * 1000);

/** A raw integer as numeric text (never a JS bigint parameter, which Postgres would type as int8). */
export const num = (v: bigint | number | string) => v.toString();

/** The all-zero address: an unset key in the program's state. */
export const NO_ADDRESS = "11111111111111111111111111111111";
export const orNull = (a: string) => (a === NO_ADDRESS ? null : a);

export const hexOf = (b: ArrayLike<number>) => Buffer.from(b as Uint8Array).toString("hex");

/** 0 Up, 1 Down (the book's sides). */
export const sideName = (s: number) => (s === 0 ? "up" : "down");
/** 0 buy, 1 sell. */
export const dirName = (d: number) => (d === 0 ? "buy" : "sell");

/** The key columns every history row starts with. */
export const keyOf = (c: Ctx) => ({ signature: c.e.signature, log_index: c.e.logIndex, at: c.at, slot: c.e.slot });

/** The next event named `name` after this one in the same top-level instruction. */
export function nextInInstruction(c: Ctx, name: string): ChainEvent | undefined {
  return c.siblings.find((s) => s.ixIndex === c.e.ixIndex && s.logIndex > c.e.logIndex && s.name === name);
}
