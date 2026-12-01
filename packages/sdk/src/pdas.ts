// Program-derived addresses of the Tredio programs. Seeds mirror the programs' documentation.
import { type Address, getAddressEncoder, getProgramDerivedAddress, getU32Encoder, getU64Encoder, getI64Encoder } from "@solana/kit";
import { sha256 } from "@noble/hashes/sha2.js";
import { TREDIO_PROGRAM_ADDRESS } from "./generated/tredio/programs";
import { TREDIO_FAUCET_PROGRAM_ADDRESS } from "./generated/faucet/programs";

const te = new TextEncoder();
export const UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111" as Address;
const addr = getAddressEncoder();
const u32 = getU32Encoder();
const u64 = getU64Encoder();
const i64 = getI64Encoder();

async function pda(seeds: Array<Uint8Array | string>, program: Address = TREDIO_PROGRAM_ADDRESS): Promise<Address> {
  const [address] = await getProgramDerivedAddress({ programAddress: program, seeds: seeds.map((s) => (typeof s === "string" ? te.encode(s) : s)) });
  return address;
}

const bytes = (b: ReadonlyUint8Array | Uint8Array) => Uint8Array.from(b);
type ReadonlyUint8Array = { readonly [n: number]: number; readonly length: number };

export const pdas = {
  config: () => pda(["config"]),
  vault: () => pda(["vault"]),
  pool: () => pda(["pool"]),
  walletAccount: (wallet: Address) => pda(["acct", bytes(addr.encode(wallet))]),
  passkeyAccount: (passkey: Uint8Array) => pda(["acct", sha256(passkey)]),
  trend: (number: number) => pda(["trend", bytes(u32.encode(number))]),
  head: (trendNumber: number, window: number | bigint) => pda(["head", bytes(u32.encode(trendNumber)), bytes(i64.encode(BigInt(window)))]),
  series: (id: number | bigint) => pda(["series", bytes(u64.encode(BigInt(id)))]),
  upMint: (id: number | bigint) => pda(["up", bytes(u64.encode(BigInt(id)))]),
  downMint: (id: number | bigint) => pda(["down", bytes(u64.encode(BigInt(id)))]),
  position: (account: Address, seriesId: number | bigint) => pda(["pos", bytes(addr.encode(account)), bytes(u64.encode(BigInt(seriesId)))]),
  perpMarket: (trendNumber: number) => pda(["perp", bytes(u32.encode(trendNumber))]),
  perpPosition: (account: Address, seq: number | bigint) => pda(["position", bytes(addr.encode(account)), bytes(u64.encode(BigInt(seq)))]),
  holding: (account: Address, trendNumber: number) => pda(["hold", bytes(addr.encode(account)), bytes(u32.encode(trendNumber))]),
  earner: (surfacer: Address) => pda(["earn", bytes(addr.encode(surfacer))]),
  faucet: () => pda(["faucet"], TREDIO_FAUCET_PROGRAM_ADDRESS),
  faucetMint: () => pda(["usdc"], TREDIO_FAUCET_PROGRAM_ADDRESS),
  faucetClaim: (wallet: Address) => pda(["claim", bytes(addr.encode(wallet))], TREDIO_FAUCET_PROGRAM_ADDRESS),
  /** A program's data account under the upgradeable loader (initialising checks its upgrade authority). */
  programData: (program: Address) => pda([bytes(addr.encode(program))], UPGRADEABLE_LOADER),
};
