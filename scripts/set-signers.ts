/**
 * Sets the registry's signer set (the admin's call, devnet): the host signers deployments/devnet.json
 * names in oracle.hosts, plus the enclave signer, with a majority threshold.
 *
 *   bun scripts/set-signers.ts --enclave     add (or rotate in) the enclave signer's current key
 *
 * The enclave makes its key in memory, so after a restart it has a new one. This adds a key only
 * after its attestation fully verifies (Google's signature, production Confidential Space, the
 * recorded image, the coordinator key, a fresh nonce), then records it in deployments/devnet.json.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { attestationKeys, createRpc, Identifiers, keysFrom, readRegistry, tredio, verifyEnclaveToken } from "@tredio/sdk";
import { asAdmin } from "./lib/admin";
import { keepEnclaveRule } from "./lib/enclave-rule";

const ROOT = join(import.meta.dir, "..");
const FILE = join(ROOT, "deployments/devnet.json");
const D = JSON.parse(readFileSync(FILE, "utf8"));
if (!process.argv.includes("--enclave")) {
  console.log("usage: bun scripts/set-signers.ts --enclave");
  process.exit(2);
}
const hosts: string[] = D.oracle.hosts ?? D.oracle.signers;
const E = D.enclave as { url: string; imageDigest: string; coordinator: string };

const nonce = `s${crypto.randomUUID().replaceAll("-", "")}`;
const att = (await (await fetch(`${E.url}/attestation?nonce=${nonce}`)).json()) as { address: string; token: string };
const verdict = await verifyEnclaveToken(att.token, { signer: att.address, nonce, imageDigest: E.imageDigest, coordinatorKey: E.coordinator }, await attestationKeys());
if (!verdict.ok) {
  console.log(`the enclave's attestation does not verify, so its key is not added:\n  ${verdict.problems.join("\n  ")}`);
  process.exit(1);
}

const signers = [...hosts, att.address] as Address[];
const threshold = Math.floor(signers.length / 2) + 1;
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const before = await readRegistry(rpc, D.accounts.registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));
if (JSON.stringify([...before.signers].sort()) === JSON.stringify([...signers].sort()) && before.threshold === threshold) {
  console.log(`the registry already holds this set, ${threshold} of ${signers.length}`);
} else {
  // The admin signs: the deployer while it is the admin, or two of the multisig's members once the vault is (scripts/lib/admin.ts).
  // With the enclave rule on, the rule moves to the new key in the same transaction (scripts/lib/enclave-rule.ts).
  const signature = await asAdmin(`signer set ${threshold} of ${signers.length}`, async (admin) => keepEnclaveRule(rpc, D.accounts.registry, admin, await tredio.getSetSignersInstructionAsync({ registry: D.accounts.registry, admin, signers, threshold }), att.address as Address));
  console.log(`signer set is now ${threshold} of ${signers.length}: ${signature}`);
}
// Who runs each signer (deploy/signer/OPERATORS.md): the enclave's entry follows its new key.
const operators = (D.oracle.operators ?? []).map((o: { kind: string }) => (o.kind === "enclave" ? { ...o, address: att.address } : o));
D.oracle = { ...D.oracle, hosts, signers, threshold, operators };
D.enclave = { ...D.enclave, signer: att.address };
writeFileSync(FILE, `${JSON.stringify(D, null, 2)}\n`);
