/**
 * Changes the registry's parameters (the admin's call, devnet). Reads the parameters on chain, applies
 * the overrides given, prints both and sends only with --send; with no override it prints them.
 *
 *   bun scripts/set-params.ts                         print the parameters on chain
 *   bun scripts/set-params.ts --maxMoveBps 2000       show the change
 *   bun scripts/set-params.ts --maxMoveBps 2000 --send
 *
 * Every field of RegistryParams may be given by its name (stalenessLimit, maxMoveBps, attentionFloor,
 * coolingWindow, retireWindow, staleRetireWindow, settlementTolerance, maxReportAge, maxFutureSkew);
 * the program checks the bounds and refuses values outside them.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { createRpc, Identifiers, keysFrom, loadKeypair, readRegistry, send, tredio } from "@tredio/sdk";

const ROOT = join(import.meta.dir, "..");
const FILE = join(ROOT, "deployments/devnet.json");
const D = JSON.parse(readFileSync(FILE, "utf8"));
const FIELDS = ["stalenessLimit", "maxMoveBps", "attentionFloor", "coolingWindow", "retireWindow", "staleRetireWindow", "settlementTolerance", "maxReportAge", "maxFutureSkew"] as const;
type Field = (typeof FIELDS)[number];

const args = process.argv.slice(2);
const overrides: Partial<Record<Field, bigint>> = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--send") continue;
  const name = a.replace(/^--/, "") as Field;
  if (!FIELDS.includes(name) || args[i + 1] === undefined || !/^\d+$/.test(args[i + 1]!)) {
    console.log(`unknown or incomplete argument ${a}; fields: ${FIELDS.join(", ")}`);
    process.exit(2);
  }
  overrides[name] = BigInt(args[++i]!);
}

const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const view = await readRegistry(rpc, D.accounts.registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));
const current = view.raw.params;
const next = { ...current, ...overrides };
for (const f of FIELDS) console.log(`${f.padEnd(20)} ${String(current[f]).padStart(12)}${overrides[f] !== undefined && overrides[f] !== current[f] ? `  ->  ${next[f]}` : ""}`);
const changed = FIELDS.filter((f) => next[f] !== current[f]);
if (changed.length === 0) process.exit(0);
if (!args.includes("--send")) {
  console.log("\nnothing sent; add --send to change these on chain");
  process.exit(0);
}
const admin = await loadKeypair(process.env.ADMIN_KEYPAIR ?? join(homedir(), ".config/tredio-solana/devnet/deployer.json"));
const sent = await send(rpc, admin, [await tredio.getSetParamsInstructionAsync({ registry: D.accounts.registry as Address, admin, params: next })]);
console.log(`\nparameters changed (${changed.join(", ")}): ${sent.signature}`);
if (D.params?.registry && typeof D.params.registry === "object") {
  for (const f of changed) D.params.registry[f] = Number(next[f]);
  writeFileSync(FILE, `${JSON.stringify(D, null, 2)}\n`);
  console.log("deployments/devnet.json updated");
}
