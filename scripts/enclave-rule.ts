/**
 * Shows or sets the enclave rule (the admin's call through scripts/lib/admin.ts, a multisig proposal
 * once the vault is the admin). With the rule on, a report the attested signer signed is normal; a
 * report without it is accepted only after it has signed nothing for the fallback window, each update
 * held within the fallback bound of its trend's anchor (the last index it signed), and every listing
 * needs it. The attested signer must be in the signer set; `bun scripts/set-signers.ts --enclave`
 * moves the rule to the enclave's new key in the same proposal.
 *
 *   bun scripts/enclave-rule.ts                                   show the rule
 *   bun scripts/enclave-rule.ts --on [--after 300] [--bound-bps 2000] [--send]
 *                                                                 name the enclave's key (deployments enclave.signer)
 *   bun scripts/enclave-rule.ts --off [--send]
 *
 * The window must stay within the registry's settlement tolerance (900 s on devnet), so a series that
 * expires while the enclave is silent still settles at a fallback report; 0 keeps a default (300 s, 20%).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { createRpc, fetchRegistryWithExtension, keysFrom, tredio } from "@tredio/sdk";
import { asAdmin } from "./lib/admin";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8"));
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : 0;
};
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const registry = D.accounts.registry as Address;
const { data: r, ext } = await fetchRegistryWithExtension(rpc, registry);
if (!ext) {
  console.log("the registry has no extension yet: bun scripts/extend-state.ts --send");
  process.exit(args.length ? 1 : 0);
}
const signers = r.signers.slice(0, r.signerCount);
console.log(`enclave rule: ${ext.attested ? `on, attested signer ${ext.attested}` : "off"}`);
console.log(`  fallback after ${ext.fallbackAfter} s of silence, each update within ${ext.fallbackMaxMoveBps / 100}% of its anchor; ${ext.fallbackReports} fallback reports so far`);
if (ext.attested) console.log(`  last signed by the attested signer ${new Date(ext.attestedSignedAt * 1000).toISOString()}`);
const on = args.includes("--on");
if (!on && !args.includes("--off")) process.exit(0);
const attested = (on ? D.enclave?.signer : "11111111111111111111111111111111") as Address;
if (on && !signers.includes(attested)) {
  console.log(`the enclave's key ${attested} is not in the signer set; nothing sent`);
  process.exit(1);
}
const [fallbackAfter, fallbackMaxMoveBps] = [BigInt(flag("--after")), BigInt(flag("--bound-bps"))];
if (fallbackAfter > r.params.settlementTolerance || (fallbackAfter !== 0n && fallbackAfter < 30n) || (fallbackMaxMoveBps !== 0n && (fallbackMaxMoveBps < 100n || fallbackMaxMoveBps > 9_000n))) {
  console.log(`out of bounds: --after 30 to ${r.params.settlementTolerance} s, --bound-bps 100 to 9000 (0 for the defaults); nothing sent`);
  process.exit(2);
}
console.log(`\nset: ${on ? `attested ${attested}, after ${fallbackAfter || 300n} s, bound ${fallbackMaxMoveBps || 2_000n} bps` : "off"}`);
if (!args.includes("--send")) {
  console.log("nothing sent; add --send");
  process.exit(0);
}
const sig = await asAdmin(`enclave rule ${on ? "on" : "off"}`, async (admin) => [await tredio.getSetEnclaveRuleInstructionAsync({ registry, admin, attested, fallbackAfter, fallbackMaxMoveBps })]);
console.log(`enclave rule set: ${sig}`);
