// The registry's and the pool's extensions (programs/tredio/src/ext.rs), appended after each account's
// original bytes by `resize_registry` and `resize_pool`. An account that has not been extended has none:
// every rule off, the fair-value model at today's constants, the pool paying first come, first served.
import { AccountRole, type Address, type GetAccountInfoApi, getAddressDecoder, type Instruction, type ReadonlyUint8Array, type Rpc } from "@solana/kit";
import { DEFAULT_FAIR_PARAMS_WAD, type FairParamsWad, fairParamsFromExt } from "./fair-exact";
import { findMarkerPda } from "./generated/tredio/pdas";

/** Where the registry's extension starts: its discriminator and `Registry` (the live account's length). */
export const REGISTRY_LEN = 234_336;
export const REGISTRY_EXT_LEN = 928;
/** The pool's Borsh bytes end at 33; its extension starts at the next 8-byte boundary. */
export const POOL_EXT_OFFSET = 40;
export const POOL_EXT_LEN = 128 + 64 * 152;
export const EXT_SLOTS = 64;

/** With the enclave rule on: how long the attested signer may be silent before a fallback report (s). */
export const DEFAULT_FALLBACK_AFTER = 300;
/** How far a fallback report may move a trend from its anchor. */
export const DEFAULT_FALLBACK_MAX_MOVE_BPS = 2_000;

/** Perp rules (`ext::RULE_*`). */
export const RULE_HAIRCUT = 1n;
export const RULE_OPEN_FILLS = 2n;

export interface RegistryExtension {
  /** The attested (enclave) signer; null when the enclave rule is off. */
  attested: Address | null;
  /** When the attested signer last signed an accepted report or listing (unix seconds). */
  attestedSignedAt: number;
  /** The fallback window and bound in force (defaults filled in). */
  fallbackAfter: number;
  fallbackMaxMoveBps: number;
  /** The fair-value parameters in force (defaults filled in), and as stored (0 is the default). */
  fair: FairParamsWad;
  stored: { variancePerSecWad: bigint; changesPerSecWad: bigint; driftPerSecWad: bigint };
  /** Reports accepted without the attested signer. */
  fallbackReports: bigint;
  /** Per slot: the trend the anchor belongs to (0 for none) and the anchor index. */
  anchors: Array<{ number: number; index: bigint }>;
}

const ZERO = "11111111111111111111111111111111";

/** The registry's extension from the registry account's bytes, or null when it has not been extended. */
export function registryExtensionOf(data: ReadonlyUint8Array | Uint8Array): RegistryExtension | null {
  if (data.length < REGISTRY_LEN + REGISTRY_EXT_LEN) return null;
  const at = REGISTRY_LEN;
  const dv = new DataView(data.buffer, data.byteOffset + at, REGISTRY_EXT_LEN);
  const attested = getAddressDecoder().decode(data.slice(at, at + 32));
  const fallbackAfter = Number(dv.getBigInt64(40, true));
  const fallbackMaxMoveBps = Number(dv.getBigInt64(48, true));
  const stored = { variancePerSecWad: dv.getBigUint64(56, true), changesPerSecWad: dv.getBigUint64(64, true), driftPerSecWad: dv.getBigInt64(72, true) };
  const anchors: Array<{ number: number; index: bigint }> = [];
  for (let s = 0; s < EXT_SLOTS; s++) anchors.push({ index: dv.getBigUint64(160 + 8 * s, true), number: dv.getUint32(160 + 8 * EXT_SLOTS + 4 * s, true) });
  return {
    attested: attested === ZERO ? null : attested,
    attestedSignedAt: Number(dv.getBigInt64(32, true)),
    fallbackAfter: fallbackAfter === 0 ? DEFAULT_FALLBACK_AFTER : fallbackAfter,
    fallbackMaxMoveBps: fallbackMaxMoveBps === 0 ? DEFAULT_FALLBACK_MAX_MOVE_BPS : fallbackMaxMoveBps,
    fair: fairParamsFromExt(stored.variancePerSecWad, stored.changesPerSecWad, stored.driftPerSecWad),
    stored,
    fallbackReports: dv.getBigUint64(80, true),
    anchors,
  };
}

/** The fair-value parameters a registry account holds: today's constants when it has no extension. */
export function fairParamsOf(registryData: ReadonlyUint8Array | Uint8Array): FairParamsWad {
  return registryExtensionOf(registryData)?.fair ?? DEFAULT_FAIR_PARAMS_WAD;
}

/**
 * The registry's fair-value parameters, reading only its extension's bytes (under a kilobyte of the
 * 234 KB account): for a browser that needs the parameters and nothing else of the registry.
 */
export async function fetchFairParams(rpc: Rpc<GetAccountInfoApi>, registry: Address, commitment: "processed" | "confirmed" | "finalized" = "confirmed"): Promise<FairParamsWad> {
  const r = await rpc.getAccountInfo(registry, { encoding: "base64", commitment, dataSlice: { offset: REGISTRY_LEN, length: REGISTRY_EXT_LEN } }).send();
  const b64 = r.value?.data?.[0];
  if (!b64) return DEFAULT_FAIR_PARAMS_WAD;
  const ext = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  if (ext.length < REGISTRY_EXT_LEN) return DEFAULT_FAIR_PARAMS_WAD;
  const padded = new Uint8Array(REGISTRY_LEN + REGISTRY_EXT_LEN);
  padded.set(ext, REGISTRY_LEN);
  return fairParamsOf(padded);
}

export interface SideAggregate {
  /** Sum of the counted positions' contracts, and of contracts times entry index. */
  qty: bigint;
  entry: bigint;
  /** Funding the side owes (negative: is owed) as of the market's cumulative funding `synced`. */
  owed: bigint;
  synced: bigint;
  count: bigint;
}

export interface PerpSlotAggregate {
  trendNumber: number;
  /** The trend whose every open position was found counted; 0 when none. */
  reconciled: number;
  long: SideAggregate;
  short: SideAggregate;
}

export interface PoolExtension {
  insurance: bigint;
  /** What the pool paid beyond its cash while every claim was covered: its own cash is `cash - deficit`. */
  deficit: bigint;
  rules: bigint;
  insuranceFeeBps: bigint;
  /** Positions filled after this time are counted at their fill; earlier ones are registered. */
  since: bigint;
  epoch: bigint;
  sinceNumber: bigint;
  counted: bigint;
  haircuts: bigint;
  slots: PerpSlotAggregate[];
}

const u128 = (dv: DataView, at: number) => dv.getBigUint64(at, true) | (dv.getBigUint64(at + 8, true) << 64n);
const i128 = (dv: DataView, at: number) => BigInt.asIntN(128, u128(dv, at));

function side(dv: DataView, at: number): SideAggregate {
  return { qty: u128(dv, at), entry: u128(dv, at + 16), owed: i128(dv, at + 32), synced: i128(dv, at + 48), count: dv.getBigUint64(at + 64, true) };
}

/** The pool's extension from the pool account's bytes, or null when it has not been extended. */
export function poolExtensionOf(data: ReadonlyUint8Array | Uint8Array): PoolExtension | null {
  if (data.length < POOL_EXT_OFFSET + POOL_EXT_LEN) return null;
  const dv = new DataView(data.buffer, data.byteOffset + POOL_EXT_OFFSET, POOL_EXT_LEN);
  const u = (k: number) => dv.getBigUint64(8 * k, true);
  const slots: PerpSlotAggregate[] = [];
  for (let s = 0; s < EXT_SLOTS; s++) {
    const at = 128 + 152 * s;
    slots.push({ trendNumber: dv.getUint32(at, true), reconciled: dv.getUint32(at + 4, true), long: side(dv, at + 8), short: side(dv, at + 80) });
  }
  return { insurance: u(0), deficit: u(1), rules: u(2), insuranceFeeBps: u(3), since: dv.getBigInt64(32, true), epoch: u(5), sinceNumber: u(6), counted: u(7), haircuts: u(8), slots };
}

/** The pool's own cash: its cash less any deficit. */
export const ownCash = (cash: bigint, ext: PoolExtension | null) => cash - (ext?.deficit ?? 0n);

/** A position's count marker (PDA `["counted", position]`), which `execute_perp`, `settle_retired` and `liquidate` take as their first remaining account (writable). */
export async function countMarker(position: Address): Promise<Address> {
  return (await findMarkerPda({ position }))[0];
}

/** Whether a position is in the pool's aggregates without a marker: filled after they began. */
export const countedAtFill = (openedAt: bigint, ext: PoolExtension) => openedAt > ext.since;

/**
 * `ix` (an `execute_perp`, `settle_retired` or `liquidate` of `position`) with the position's count
 * marker as its first remaining account. Once the pool is extended, the program needs it for a position
 * filled before the aggregates began; for any other it is ignored, so a keeper always passes it.
 */
export async function withCountMarker<T extends Instruction>(ix: T, position: Address): Promise<T> {
  return { ...ix, accounts: [...(ix.accounts ?? []), { address: await countMarker(position), role: AccountRole.WRITABLE }] };
}
