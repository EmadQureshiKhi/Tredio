/**
 * Tredio's address lookup table: the accounts nearly every Tredio transaction names (config,
 * registry, vault, pool, test USDC, the token and system programs, sysvars), so a transaction names
 * each in one byte instead of 32. The sponsor accepts this table and no other.
 *
 *   bun apps/relayer/scripts/lookup-table.ts            create it, or extend it with missing entries
 *
 * The deployer is its authority. Entries are only ever appended, so a transaction compiled before an
 * extension still resolves. Writes `accounts.lookupTable` in deployments/<cluster>.json.
 * DEPLOYER_KEYPAIR (default ~/.config/tredio-solana/<cluster>/deployer.json), SOLANA_CLUSTER,
 * HELIUS_API_KEYS.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, AccountRole, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, type Instruction } from "@solana/kit";
import { createRpc, keysFrom, loadKeypair, pdas, send, TREDIO_FAUCET_PROGRAM_ADDRESS, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";

export const LOOKUP_TABLE_PROGRAM = "AddressLookupTab1e1111111111111111111111111" as Address;
const SYSTEM = "11111111111111111111111111111111" as Address;
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as Address;
const SYSVAR_INSTRUCTIONS = "Sysvar1nstructions1111111111111111111111111" as Address;
const SYSVAR_RENT = "SysvarRent111111111111111111111111111111111" as Address;
const SYSVAR_CLOCK = "SysvarC1ock11111111111111111111111111111111" as Address;

const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
if (CLUSTER !== "devnet") throw new Error("this script runs on devnet only");
const FILE = join(import.meta.dir, `../../../deployments/${CLUSTER}.json`);
const d = JSON.parse(readFileSync(FILE, "utf8"));
const rpc = createRpc({ cluster: CLUSTER, heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const deployer = await loadKeypair(process.env.DEPLOYER_KEYPAIR ?? join(homedir(), `.config/tredio-solana/${CLUSTER}/deployer.json`));

const wanted: Address[] = [
  d.accounts.config,
  d.accounts.registry,
  d.accounts.vault,
  d.accounts.pool,
  d.accounts.usdcMint,
  await pdas.faucet(),
  await pdas.faucetMint(),
  TOKEN,
  SYSTEM,
  ATA,
  SYSVAR_INSTRUCTIONS,
  SYSVAR_RENT,
  SYSVAR_CLOCK,
  TREDIO_PROGRAM_ADDRESS,
  TREDIO_FAUCET_PROGRAM_ADDRESS,
];

const u32 = (n: number) => Uint8Array.from([n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255]);
const u64 = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};
const enc = getAddressEncoder();
const dec = getAddressDecoder();

/** The addresses a table holds (its data after the 56-byte header). */
async function contents(table: Address): Promise<Address[] | null> {
  const r = await rpc.getAccountInfo(table, { encoding: "base64", commitment: "confirmed" }).send();
  if (!r.value) return null;
  const data = Buffer.from(r.value.data[0], "base64");
  const out: Address[] = [];
  for (let at = 56; at + 32 <= data.length; at += 32) out.push(dec.decode(data.subarray(at, at + 32)));
  return out;
}

function extend(table: Address, addresses: Address[]): Instruction {
  const data = new Uint8Array(4 + 8 + 32 * addresses.length);
  data.set(u32(2), 0);
  data.set(u64(BigInt(addresses.length)), 4);
  addresses.forEach((a, i) => data.set(Uint8Array.from(enc.encode(a)), 12 + 32 * i));
  return {
    programAddress: LOOKUP_TABLE_PROGRAM,
    accounts: [
      { address: table, role: AccountRole.WRITABLE },
      { address: deployer.address, role: AccountRole.READONLY_SIGNER, signer: deployer } as never,
      { address: deployer.address, role: AccountRole.WRITABLE_SIGNER, signer: deployer } as never,
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data,
  };
}

let table = d.accounts.lookupTable as Address | undefined;
let have = table ? await contents(table) : null;
if (!table || !have) {
  const slot = await rpc.getSlot({ commitment: "finalized" }).send();
  const [address, bump] = await getProgramDerivedAddress({ programAddress: LOOKUP_TABLE_PROGRAM, seeds: [Uint8Array.from(enc.encode(deployer.address)), u64(slot)] });
  const create: Instruction = {
    programAddress: LOOKUP_TABLE_PROGRAM,
    accounts: [
      { address, role: AccountRole.WRITABLE },
      { address: deployer.address, role: AccountRole.READONLY_SIGNER, signer: deployer } as never,
      { address: deployer.address, role: AccountRole.WRITABLE_SIGNER, signer: deployer } as never,
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: Uint8Array.from([...u32(0), ...u64(slot), bump]),
  };
  const sent = await send(rpc, deployer, [create, extend(address, wanted)], { computeUnits: 50_000 });
  console.log("created", address, sent.signature);
  table = address;
  d.accounts.lookupTable = address;
  writeFileSync(FILE, `${JSON.stringify(d, null, 2)}\n`);
} else {
  const missing = wanted.filter((a) => !have!.includes(a));
  if (missing.length) {
    const sent = await send(rpc, deployer, [extend(table, missing)], { computeUnits: 50_000 });
    console.log("extended", table, "with", missing.length, sent.signature);
  } else console.log("up to date", table);
}
// A table serves transactions one slot after it changes.
await Bun.sleep(1500);
have = await contents(table!);
console.log(`${table}: ${have?.length ?? 0} addresses`);
process.exit(0);
