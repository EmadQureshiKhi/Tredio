/**
 * Appends the registry's and the pool's extensions (programs/tredio/src/ext.rs) after the release of
 * 2026-12-07: `resize_registry` and `resize_pool`, which anyone may send and the deployer pays the rent
 * for. Every rule they hold starts off: the enclave rule, the fair-value parameters (today's constants),
 * the haircut, opens that always fill, the insurance share. From the pool's resize on, fills are
 * counted in its aggregates, positions filled before it are registered (`bun scripts/perp-rules.ts
 * --register`, or the keeper), and closes of those positions name their count marker (the keeper does).
 *
 *   bun scripts/extend-state.ts          show what is extended
 *   bun scripts/extend-state.ts --send   extend what is not
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, fetchEncodedAccount } from "@solana/kit";
import { createRpc, keysFrom, loadKeypair, POOL_EXT_LEN, POOL_EXT_OFFSET, REGISTRY_EXT_LEN, REGISTRY_LEN, send, tredio } from "@tredio/sdk";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const D = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8"));
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana", CLUSTER);
const rpc = createRpc({ cluster: CLUSTER, heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });

const len = async (a: string) => {
  const acc = await fetchEncodedAccount(rpc, a as Address, { commitment: "confirmed" });
  return acc.exists ? acc.data.length : 0;
};
const [registryLen, poolLen] = await Promise.all([len(D.accounts.registry), len(D.accounts.pool)]);
const registryDone = registryLen >= REGISTRY_LEN + REGISTRY_EXT_LEN;
const poolDone = poolLen >= POOL_EXT_OFFSET + POOL_EXT_LEN;
console.log(`registry ${registryLen} bytes: ${registryDone ? "extended" : `not extended (grows to ${REGISTRY_LEN + REGISTRY_EXT_LEN})`}`);
console.log(`pool     ${poolLen} bytes: ${poolDone ? "extended" : `not extended (grows to ${POOL_EXT_OFFSET + POOL_EXT_LEN})`}`);
if (registryDone && poolDone) process.exit(0);
if (!process.argv.includes("--send")) {
  console.log("\nnothing sent; add --send to extend (the program must already be the release of 2026-12-07)");
  process.exit(0);
}
const payer = await loadKeypair(process.env.PAYER_KEYPAIR ?? join(KEYS, "deployer.json"));
const registry = D.accounts.registry as Address;
if (!registryDone) console.log(`registry extended: ${(await send(rpc, payer, [await tredio.getResizeRegistryInstructionAsync({ registry, payer })])).signature}`);
if (!poolDone) console.log(`pool extended: ${(await send(rpc, payer, [await tredio.getResizePoolInstructionAsync({ registry, payer })])).signature}`);
