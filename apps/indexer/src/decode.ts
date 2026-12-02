/**
 * Anchor events from their bytes (an 8-byte discriminator, then the Borsh-encoded fields), with
 * the decoders the SDK generates from the programs' IDLs. New events in the SDK are picked up
 * without a change here.
 */
import { faucet, tredio } from "@tredio/sdk";
import type { ProgramName } from "./deployments";

export type TredioEventName = keyof typeof tredio.TredioEvent;
export type FaucetEventName = keyof typeof faucet.TredioFaucetEvent;

type Namespace = Record<string, unknown>;
type DecodedBy<NS, N extends string> = `get${N}EventDecoder` extends keyof NS
  ? NS[`get${N}EventDecoder`] extends () => { decode(bytes: Uint8Array): infer T }
    ? T
    : never
  : never;

/** The decoded fields of each tredio event, by name (bigint for 64-bit and wider integers, bytes as Uint8Array). */
export type TredioEvents = { [N in TredioEventName]: DecodedBy<typeof tredio, N> };
export type FaucetEvents = { [N in FaucetEventName]: DecodedBy<typeof faucet, N> };

export interface Decoded {
  name: string;
  data: Record<string, unknown>;
}

/** Undecodable bytes in a followed program's frame: a discriminator no decoder knows, or fields that do not fit. */
export const UNKNOWN = "Unknown";

interface Family {
  identify: (bytes: Uint8Array) => number;
  names: Record<number, string>;
  ns: Namespace;
  cache: Map<string, { decode(bytes: Uint8Array): unknown }>;
}

const families: Record<ProgramName, Family> = {
  tredio: { identify: (b) => tredio.identifyTredioEvent(b), names: tredio.TredioEvent as unknown as Record<number, string>, ns: tredio as unknown as Namespace, cache: new Map() },
  faucet: { identify: (b) => faucet.identifyTredioFaucetEvent(b), names: faucet.TredioFaucetEvent as unknown as Record<number, string>, ns: faucet as unknown as Namespace, cache: new Map() },
};

export function decodeEvent(program: ProgramName, bytes: Uint8Array): Decoded {
  const f = families[program];
  let name: string;
  try {
    name = f.names[f.identify(bytes)]!;
  } catch {
    return { name: UNKNOWN, data: { discriminator: hex(bytes.slice(0, 8)) } };
  }
  let decoder = f.cache.get(name);
  if (!decoder) {
    const make = f.ns[`get${name}EventDecoder`];
    if (typeof make !== "function") return { name: UNKNOWN, data: { discriminator: hex(bytes.slice(0, 8)), event: name } };
    decoder = (make as () => { decode(bytes: Uint8Array): unknown })();
    f.cache.set(name, decoder);
  }
  try {
    return { name, data: decoder.decode(bytes) as Record<string, unknown> };
  } catch (e) {
    return { name: UNKNOWN, data: { discriminator: hex(bytes.slice(0, 8)), event: name, error: e instanceof Error ? e.message : String(e) } };
  }
}

export const hex = (b: ArrayLike<number>) => Buffer.from(b as Uint8Array).toString("hex");

/** Decoded fields as JSON: integers wider than 32 bits as decimal strings, bytes as hex. */
export function toJson(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return hex(v);
  if (Array.isArray(v)) return v.map(toJson);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJson(x)]));
  return v;
}
