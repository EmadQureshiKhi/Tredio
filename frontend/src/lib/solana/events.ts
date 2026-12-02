import type { Decoder, ReadonlyUint8Array } from "@solana/kit";
import { tredio } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "@/lib/config";
import { base64Decode } from "./encoding";

/**
 * The Tredio program's events, decoded from a transaction's logs. Anchor writes each event as a
 * `Program data: <base64>` line (8-byte discriminator, then the fields) while the program runs; the
 * generated client has a decoder per event. A confirmed transaction is not always a fill (a post-only
 * order that would cross is skipped, an IOC with nothing to cross does nothing, a perp request is
 * refunded later), so screens read what happened from these.
 */

export type TredioEvents = {
  Trade: tredio.TradeEvent;
  OrderPlaced: tredio.OrderPlacedEvent;
  OrderSkipped: tredio.OrderSkippedEvent;
  OrderCancelled: tredio.OrderCancelledEvent;
  SetsMinted: tredio.SetsMintedEvent;
  SetsRedeemed: tredio.SetsRedeemedEvent;
  WinningsRedeemed: tredio.WinningsRedeemedEvent;
  SeatCollected: tredio.SeatCollectedEvent;
  PerpRequested: tredio.PerpRequestedEvent;
  PerpRefunded: tredio.PerpRefundedEvent;
  PositionOpened: tredio.PositionOpenedEvent;
  PositionClosed: tredio.PositionClosedEvent;
  CoinTrade: tredio.CoinTradeEvent;
  Deposited: tredio.DepositedEvent;
  Withdrawn: tredio.WithdrawnEvent;
  SessionGranted: tredio.SessionGrantedEvent;
  SessionRevoked: tredio.SessionRevokedEvent;
  AccountOpened: tredio.AccountOpenedEvent;
  OutcomeMoved: tredio.OutcomeMovedEvent;
  CurationClaimed: tredio.CurationClaimedEvent;
};

export type EventName = keyof TredioEvents;
export type AnyEvent = { [K in EventName]: { name: K; data: TredioEvents[K] } }[EventName];

interface Known {
  name: string;
  discriminator: ReadonlyUint8Array;
  decoder: Decoder<unknown>;
}

const known: Known[] = (() => {
  const mod = tredio as unknown as Record<string, unknown>;
  const out: Known[] = [];
  for (const key of Object.keys(mod)) {
    const m = /^([A-Z0-9_]+)_EVENT_DISCRIMINATOR$/.exec(key);
    if (!m) continue;
    const name = m[1]!
      .toLowerCase()
      .split("_")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join("");
    const decoder = mod[`get${name}EventDecoder`];
    if (typeof decoder === "function") out.push({ name, discriminator: mod[key] as ReadonlyUint8Array, decoder: (decoder as () => Decoder<unknown>)() });
  }
  return out;
})();

const startsWith = (data: Uint8Array, prefix: ReadonlyUint8Array) => prefix.length <= data.length && Array.from({ length: prefix.length }, (_, i) => i).every((i) => data[i] === prefix[i]);

/** Every event the Tredio program emitted in these logs, in order. Lines from other programs are skipped. */
export function eventsOf(logs: readonly string[]): AnyEvent[] {
  const program = DEPLOYMENT.programs.tredio;
  const stack: string[] = [];
  const out: AnyEvent[] = [];
  for (const line of logs) {
    const invoke = /^Program (\w+) invoke/.exec(line);
    if (invoke) {
      stack.push(invoke[1]!);
      continue;
    }
    if (/^Program (\w+) (success|failed)/.test(line)) {
      stack.pop();
      continue;
    }
    if (stack[stack.length - 1] !== program || !line.startsWith("Program data: ")) continue;
    let data: Uint8Array;
    try {
      data = base64Decode(line.slice("Program data: ".length).trim());
    } catch {
      continue;
    }
    const k = known.find((e) => startsWith(data, e.discriminator));
    if (k) out.push({ name: k.name, data: k.decoder.decode(data) } as AnyEvent);
  }
  return out;
}

/** The events of one kind. */
export function eventsNamed<K extends EventName>(events: readonly AnyEvent[], name: K): TredioEvents[K][] {
  return events.filter((e) => e.name === name).map((e) => e.data as TredioEvents[K]);
}
