/**
 * Retires live trends now, by identifier, through the admin (`retire_trend`; a multisig proposal once
 * the vault is the admin, several trends in one proposal). A retirement by the admin is exactly a stale
 * retirement: at the trend's last signed index, from now; its series settle at that index, its perps at
 * it (funding up to now), and its slot waits ten days before a listing may take it. For moving trends
 * onto a new scale: retire, then list again as new trends.
 *
 *   bun scripts/retire-trends.ts topic:gta-vi person:jensen-huang        show what would retire
 *   bun scripts/retire-trends.ts topic:gta-vi person:jensen-huang --send
 *
 * Retirements go out ten to a proposal.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { createRpc, Identifiers, keysFrom, readRegistry, tredio } from "@tredio/sdk";
import { asAdmin } from "./lib/admin";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8"));
const ids = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!ids.length) {
  console.log("usage: bun scripts/retire-trends.ts <identifier>... [--send]");
  process.exit(2);
}
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const registry = D.accounts.registry as Address;
const reg = await readRegistry(rpc, registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));
const picked = ids.map((id) => ({ id, t: reg.trends.find((t) => t.id === id && t.status !== "retired") }));
for (const { id, t } of picked) console.log(t ? `  ${id}: trend ${t.number} in slot ${t.slot}, ${t.status}, retires at ${(t.index / 1e6).toFixed(2)} points` : `  ${id}: no live trend by that identifier`);
const live = picked.flatMap(({ t }) => (t ? [t] : []));
if (live.length !== ids.length) {
  console.log("nothing sent: every identifier must name a live trend");
  process.exit(1);
}
if (!process.argv.includes("--send")) {
  console.log("nothing sent; add --send");
  process.exit(0);
}
for (let i = 0; i < live.length; i += 10) {
  const batch = live.slice(i, i + 10);
  const sig = await asAdmin(`retire ${batch.map((t) => t.id).join(", ")}`, async (admin) => Promise.all(batch.map((t) => tredio.getRetireTrendInstructionAsync({ registry, admin, slot: t.slot, number: t.number }))));
  console.log(`retired ${batch.map((t) => t.id).join(", ")}: ${sig}`);
}
