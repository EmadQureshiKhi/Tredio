/**
 * Changes the perps pool's ceiling on each side's open interest (the admin's call, devnet). Reads the
 * pool on chain and prints its cash, the ceiling and what one side may hold at a few indexes; with
 * --max it shows the change, and it sends only with --send.
 *
 *   bun scripts/set-max-oi.ts                       print the pool and the caps
 *   bun scripts/set-max-oi.ts --max 50000           show the change (USDC)
 *   bun scripts/set-max-oi.ts --max 50000 --send
 *
 * Each side's cap at a fill is the pool's cash times 2 times the index over 100 points (at least a
 * fifth), and at most this ceiling (`oi_cap` in programs/tredio/src/instructions/perps.rs). The
 * program keeps the ceiling within 1,000 and 100,000,000 USDC and refuses anything else.
 * ADMIN_KEYPAIR names the admin's keypair file (default ~/.config/tredio-solana/devnet/deployer.json).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { createRpc, keysFrom, liveTrendCount, oiCap, tredio } from "@tredio/sdk";
import { asAdmin } from "./lib/admin";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8"));
const MIN = 1_000n * 1_000_000n;
const MAX = 100_000_000n * 1_000_000n;

const args = process.argv.slice(2);
let next: bigint | null = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--send") continue;
  if (a === "--max" && /^\d+(\.\d{1,6})?$/.test(args[i + 1] ?? "")) {
    const [whole, frac = ""] = args[++i]!.split(".");
    next = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
    continue;
  }
  console.log(`unknown or incomplete argument ${a}; usage: --max <USDC> [--send]`);
  process.exit(2);
}

const usdc = (u: bigint) => (Number(u) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const pool = (await tredio.fetchPool(rpc, D.accounts.pool as Address)).data;
const live = liveTrendCount((await tredio.fetchRegistry(rpc, D.accounts.registry as Address)).data.slots);
const show = (ceiling: bigint) => [20n, 50n, 100n].map((p) => `${p} points ${usdc(oiCap(pool.cash, ceiling, p * 1_000_000n, live))}`).join(", ");
console.log(`pool cash            ${usdc(pool.cash)} USDC`);
console.log(`ceiling per side     ${usdc(pool.maxOiPerSide)} USDC${next !== null && next !== pool.maxOiPerSide ? `  ->  ${usdc(next)} USDC` : ""}`);
console.log(`cap per side         ${show(pool.maxOiPerSide)} (one trend's side, with ${live} live trends sharing the pool)`);
if (next === null || next === pool.maxOiPerSide) process.exit(0);
if (next < MIN || next > MAX) {
  console.log(`\n${usdc(next)} USDC is outside the program's bounds (1,000 to 100,000,000 USDC); nothing sent`);
  process.exit(2);
}
console.log(`cap with the change  ${show(next)}`);
if (!args.includes("--send")) {
  console.log("\nnothing sent; add --send to change the ceiling on chain");
  process.exit(0);
}
const ceiling = next;
const signature = await asAdmin(`perps pool ceiling ${usdc(ceiling)} USDC`, async (admin) => [await tredio.getSetMaxOiInstructionAsync({ admin, maxOiPerSide: ceiling })]);
console.log(`\nceiling changed: ${signature}`);
