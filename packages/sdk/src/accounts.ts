// Every account of one type the program owns, found by its 8-byte discriminator, optionally narrowed
// by more filters (an exact size, or bytes at an offset such as an owner field).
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
  const filters = [memcmp(0, discriminator), ...more.map((f) => ("dataSize" in f ? { dataSize: BigInt(f.dataSize) } : memcmp(f.offset, f.bytes)))];
  const res = await rpc.getProgramAccounts(program, { encoding: "base64", filters: filters as never }).send();
  const b64 = getBase64Encoder();
  return (res as unknown as Array<{ pubkey: Address; account: { data: [string, string] } }>).map((a) => ({ address: a.pubkey, data: decoder.decode(b64.encode(a.account.data[0])) }));
}
