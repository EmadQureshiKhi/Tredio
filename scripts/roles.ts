/**
 * Who holds the program's roles, and the two changes that move them (devnet):
 *
 *   bun scripts/roles.ts                         the admin, the multisig's vault, the operator
 *   bun scripts/roles.ts operator --send         names the operator key (operator.json in TREDIO_KEYS, made if missing), as the admin
 *   bun scripts/roles.ts hand-admin --send       hands the admin to the multisig's vault (signed by the current admin key)
 *
 * The admin sets the signer set, the registry's parameters, the pool's ceiling, the config and resumes
 * paused areas; once it is the vault, each of those is a Squads proposal two members approve
 * (scripts/lib/admin.ts). The operator labels the team's accounts and may pause areas, never resume them.
 * Handing the admin over checks first that the vault belongs to a multisig with a threshold of at least
 * two and no config authority, and afterwards that the config names the vault and the old key is refused.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { type Address, createKeyPairSignerFromBytes } from "@solana/kit";
import { Connection, PublicKey } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { createRpc, keysFrom, loadKeypair, send, tredio } from "@tredio/sdk";
import { asAdmin, currentAdmin } from "./lib/admin";

const ROOT = join(import.meta.dir, "..");
const FILE = join(ROOT, "deployments/devnet.json");
const D = JSON.parse(readFileSync(FILE, "utf8"));
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet");
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const [cmd] = process.argv.slice(2);
const sending = process.argv.includes("--send");

async function operatorKey(): Promise<Address> {
  const path = join(KEYS, "operator.json");
  if (!existsSync(path)) {
    // A fresh key, written mode 600 and never printed.
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const full = new Uint8Array(64);
    full.set(seed);
    full.set(ed25519.getPublicKey(seed), 32);
    writeFileSync(path, JSON.stringify(Array.from(full)), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return (await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))))).address;
}

const { admin, isVault } = await currentAdmin();
const op = await tredio.fetchMaybeOperator(rpc, await tredio.findOperatorPda().then(([a]) => a));
console.log(`admin      ${admin}${isVault ? " (the Squads vault)" : ""}`);
console.log(`vault      ${D.squads?.vault ?? "none"}`);
console.log(`operator   ${op.exists ? op.data.key : "not set"}`);

if (cmd === "operator") {
  const key = await operatorKey();
  if (op.exists && op.data.key === key) {
    console.log("the operator is already this key");
    process.exit(0);
  }
  if (!sending) {
    console.log(`\nwould name the operator ${key}; add --send`);
    process.exit(0);
  }
  const sig = await asAdmin(`operator ${key}`, async (a) => [await tredio.getSetOperatorInstructionAsync({ admin: a, payer: a, key })]);
  console.log(`operator named: ${sig}`);
  D.roles = { ...D.roles, operator: key };
  writeFileSync(FILE, `${JSON.stringify(D, null, 2)}\n`);
} else if (cmd === "hand-admin") {
  if (isVault) {
    console.log("the vault is already the admin");
    process.exit(0);
  }
  if (!D.squads?.vault) throw new Error("no multisig in deployments/devnet.json: bun scripts/squads.ts create first");
  if (!op.exists) throw new Error("name the operator first (labels and pauses), or the team's routine calls stop");
  const conn = new Connection(process.env.SOLANA_RPC_URL ?? `https://devnet.helius-rpc.com/?api-key=${keysFrom(process.env.HELIUS_API_KEYS)[0]}`, "confirmed");
  const ms = await multisig.accounts.Multisig.fromAccountAddress(conn, new PublicKey(D.squads.multisig));
  const [vault] = multisig.getVaultPda({ multisigPda: new PublicKey(D.squads.multisig), index: 0 });
  if (vault.toBase58() !== D.squads.vault) throw new Error("the recorded vault is not the multisig's vault 0");
  if (ms.threshold < 2 || !ms.configAuthority.equals(PublicKey.default)) throw new Error(`the multisig is ${ms.threshold} of ${ms.members.length} with config authority ${ms.configAuthority.toBase58()}: not handing the admin to it`);
  console.log(`multisig   ${ms.threshold} of ${ms.members.length}, no config authority`);
  if (!sending) {
    console.log(`\nwould hand the admin to ${D.squads.vault}; add --send`);
    process.exit(0);
  }
  const key = await loadKeypair(process.env.ADMIN_KEYPAIR ?? join(KEYS, "deployer.json"));
  const sent = await send(rpc, key, [await tredio.getSetAdminInstructionAsync({ admin: key, adminArg: D.squads.vault as Address })]);
  const after = await currentAdmin();
  if (!after.isVault) throw new Error(`the config's admin is ${after.admin}, not the vault`);
  console.log(`admin handed to the vault: ${sent.signature}`);
  // The old key is refused now.
  const config = (await tredio.fetchConfig(rpc, D.accounts.config as Address)).data;
  const refused = await send(rpc, key, [
    await tredio.getSetPausedInstructionAsync({ authority: key, paused: config.paused }),
  ]).then(() => false, () => true);
  console.log(refused ? "the old admin key is refused" : "WARNING: the old admin key was not refused");
  // The audit walks every admin's transactions for signer-set changes, so the old key is kept on record.
  D.roles = { ...D.roles, admin: D.squads.vault, formerAdmins: [...new Set([...(D.roles.formerAdmins ?? []), key.address])] };
  D.squads.admin = sent.signature;
  writeFileSync(FILE, `${JSON.stringify(D, null, 2)}\n`);
} else if (cmd) {
  console.log("usage: bun scripts/roles.ts [operator | hand-admin] [--send]");
  process.exit(2);
}
