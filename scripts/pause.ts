/**
 * Shows or changes which areas of the program are paused (the config's `paused` bits; the admin's call, devnet).
 *
 *   bun scripts/pause.ts                     print what is paused
 *   bun scripts/pause.ts perps               show the change: pause perp opens
 *   bun scripts/pause.ts perps --send        pause perp opens (closes, liquidations and settlement keep working)
 *   bun scripts/pause.ts none --send         resume everything
 *
 * Areas: accounts (openings), series (new series and complete sets), book (placing orders), perps (perp opens),
 * reports (oracle reports and listings). The operator (OPERATOR_KEYPAIR, default operator.json in TREDIO_KEYS)
 * adds areas on its own; resuming any area is the admin's, sent as the admin (scripts/lib/admin.ts: the
 * deployer while it is the admin, an approved Squads proposal once the multisig's vault is).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { createRpc, keysFrom, loadKeypair, send, tredio } from "@tredio/sdk";
import { asAdmin } from "./lib/admin";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8"));
const AREAS = { accounts: 1, series: 2, book: 4, perps: 8, reports: 16 } as const;
type Area = keyof typeof AREAS;

const names = (bits: number) => (Object.keys(AREAS) as Area[]).filter((a) => bits & AREAS[a]).join(", ") || "nothing";
const args = process.argv.slice(2).filter((a) => a !== "--send");
let next: number | null = null;
if (args.length) {
  next = 0;
  for (const a of args.flatMap((x) => x.split(","))) {
    if (a === "none") continue;
    if (!(a in AREAS)) {
      console.log(`unknown area ${a}; areas: ${Object.keys(AREAS).join(", ")}, or none`);
      process.exit(2);
    }
    next |= AREAS[a as Area];
  }
}

const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const config = (await tredio.fetchConfig(rpc, D.accounts.config as Address)).data;
console.log(`paused now     ${names(config.paused)}`);
if (next === null || next === config.paused) process.exit(0);
console.log(`paused after   ${names(next)}`);
if (!process.argv.includes("--send")) {
  console.log("\nnothing sent; add --send to change it on chain");
  process.exit(0);
}
const bits = next;
const resumes = (config.paused & ~bits) !== 0;
let signature: string;
if (resumes) {
  signature = await asAdmin(`paused areas: ${names(bits)}`, async (admin) => [await tredio.getSetPausedInstructionAsync({ authority: admin, paused: bits })]);
} else {
  const operator = await loadKeypair(process.env.OPERATOR_KEYPAIR ?? join(process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet"), "operator.json"));
  signature = (await send(rpc, operator, [await tredio.getSetPausedInstructionAsync({ authority: operator, paused: bits })])).signature;
}
const after = (await tredio.fetchConfig(rpc, D.accounts.config as Address)).data;
console.log(`\nsent ${signature}; paused now ${names(after.paused)}`);
