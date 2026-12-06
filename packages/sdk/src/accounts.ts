// Every account of one type the program owns, found by its 8-byte discriminator, optionally narrowed
// by more filters (an exact size, or bytes at an offset such as an owner field). Accounts keep the
// layout they were created with, so a type that grew a field leaves older, shorter accounts behind:
// with a fixed-size decoder, only accounts of the current size are read, never decoded wrongly.
import { type Address, getBase58Decoder, getBase64Encoder, type Decoder, type ReadonlyUint8Array, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { TREDIO_PROGRAM_ADDRESS } from "./generated/tredio/programs";

export type AccountFilter = { dataSize: number } | { offset: number; bytes: ReadonlyUint8Array };

export async function programAccounts<T>(
  rpc: Rpc<SolanaRpcApi>,
  discriminator: ReadonlyUint8Array,
  decoder: Decoder<T>,
  program: Address = TREDIO_PROGRAM_ADDRESS,
  more: AccountFilter[] = [],
): Promise<Array<{ address: Address; data: T }>> {
  const b58 = getBase58Decoder();
  const memcmp = (offset: number, bytes: ReadonlyUint8Array) => ({ memcmp: { offset: BigInt(offset), bytes: b58.decode(bytes) as never, encoding: "base58" as const } });
  const sized = "fixedSize" in decoder && !more.some((f) => "dataSize" in f) ? [{ dataSize: decoder.fixedSize as number }] : [];
  const filters = [memcmp(0, discriminator), ...[...sized, ...more].map((f) => ("dataSize" in f ? { dataSize: BigInt(f.dataSize) } : memcmp(f.offset, f.bytes)))];
  const res = await rpc.getProgramAccounts(program, { encoding: "base64", filters: filters as never }).send();
  const b64 = getBase64Encoder();
  return (res as unknown as Array<{ pubkey: Address; account: { data: [string, string] } }>).map((a) => ({ address: a.pubkey, data: decoder.decode(b64.encode(a.account.data[0])) }));
}

/**
 * Every account of a type, for checks that must not miss one. A provider's program scan sometimes
 * leaves accounts out of an answer (Helius on devnet, 2026-12-06: about half of its answers, by either
 * getProgramAccounts or getProgramAccountsV2, missed two of 86 trading accounts; Solana's public
 * endpoint missed none in a dozen), so each rpc in `rpcs` scans `scans` times for addresses only, the
 * addresses are merged, and all of them are read again with getMultipleAccounts on the first rpc, which
 * also gives one consistent reading of their balances. Accounts that start with the discriminator but
 * have another size than the type's (an older layout) come back in `other`, undecoded.
 */
export async function everyProgramAccount<T>(
  rpcs: ReadonlyArray<Rpc<SolanaRpcApi>>,
  discriminator: ReadonlyUint8Array,
  decoder: Decoder<T>,
  o: { program?: Address; scans?: number } = {},
): Promise<{ accounts: Array<{ address: Address; data: T }>; other: Array<{ address: Address; size: number }> }> {
  const size = "fixedSize" in decoder ? (decoder.fixedSize as number) : null;
  const addresses = await programAccountAddresses(rpcs, discriminator, o);
  const b64 = getBase64Encoder();
  const accounts: Array<{ address: Address; data: T }> = [];
  const other: Array<{ address: Address; size: number }> = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const batch = addresses.slice(i, i + 100);
    const { value } = await rpcs[0]!.getMultipleAccounts(batch, { encoding: "base64" }).send();
    value.forEach((a, k) => {
      if (!a) return; // closed since the scan
      const bytes = b64.encode(a.data[0]);
      if (bytes.length < discriminator.length || discriminator.some((x, j) => bytes[j] !== x)) return;
      if (size !== null && bytes.length !== size) other.push({ address: batch[k]!, size: bytes.length });
      else accounts.push({ address: batch[k]!, data: decoder.decode(bytes) });
    });
  }
  return { accounts, other };
}

/**
 * The addresses of every account of one type (its discriminator) a program owns, sorted: the union of
 * `scans` address-only scans through each endpoint (a provider's scan sometimes leaves accounts out).
 */
export async function programAccountAddresses(rpcs: ReadonlyArray<Rpc<SolanaRpcApi>>, discriminator: ReadonlyUint8Array, o: { program?: Address; scans?: number } = {}): Promise<Address[]> {
  const filters = [{ memcmp: { offset: 0n, bytes: getBase58Decoder().decode(discriminator) as never, encoding: "base58" as const } }];
  const found = new Set<Address>();
  for (const rpc of rpcs) {
    for (let i = 0; i < (o.scans ?? 2); i++) {
      const res = await rpc.getProgramAccounts(o.program ?? TREDIO_PROGRAM_ADDRESS, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, filters: filters as never }).send();
      for (const a of res as unknown as Array<{ pubkey: Address }>) found.add(a.pubkey);
    }
  }
  return [...found].sort();
}

/**
 * Accounts at `addresses`, in order: decoded when it exists with the decoder's size, null when it
 * does not exist or keeps an older layout (a fixed-size type whose account is another size).
 */
export async function fetchCurrent<T>(rpc: Rpc<SolanaRpcApi>, addresses: readonly Address[], decoder: Decoder<T>): Promise<Array<T | null>> {
  const size = "fixedSize" in decoder ? (decoder.fixedSize as number) : null;
  const b64 = getBase64Encoder();
  const out: Array<T | null> = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const { value } = await rpc.getMultipleAccounts(addresses.slice(i, i + 100) as Address[], { encoding: "base64" }).send();
    for (const a of value) {
      const bytes = a ? b64.encode(a.data[0]) : null;
      out.push(bytes && (size === null || bytes.length === size) ? decoder.decode(bytes) : null);
    }
  }
  return out;
}
