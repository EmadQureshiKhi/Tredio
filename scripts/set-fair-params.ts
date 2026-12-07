/**
 * Shows or sets the fair-value model's parameters (the admin's call through scripts/lib/admin.ts): the
 * log-variance and index changes the model assumes, and a log drift (programs/tredio/src/math.rs
 * `FairParams`). The model anchors session orders, bounds where orders rest and prices the house's
 * quotes; the SDK's `upProbability` and `fairUpUsdc` read the same parameters from the registry.
 *
 *   bun scripts/set-fair-params.ts                         show them, and Up's value at the money for each window
 *   bun scripts/set-fair-params.ts --variance-per-day 0.25 --changes-per-hour 3 --drift-per-day -0.1 [--send]
 *   bun scripts/set-fair-params.ts --defaults [--send]     back to today's constants (0.36 a day, 6 an hour, no drift)
 *
 * Bounds (the program refuses others): variance 0.0001 to 16 a day, changes one a week to one every ten
 * seconds, drift at most 1 a day either way.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { createRpc, fairParamsFromExt, fetchRegistryWithExtension, keysFrom, tredio, upProbabilityWad } from "@tredio/sdk";
import { asAdmin } from "./lib/admin";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8"));
const args = process.argv.slice(2);
const num = (name: string): number | null => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : null;
};
const WAD = 1e18;
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const registry = D.accounts.registry as Address;
const { ext, fairWad } = await fetchRegistryWithExtension(rpc, registry);
const show = (label: string, p: typeof fairWad) => {
  const atMoney = [900n, 86_400n, 604_800n].map((t) => `${Number(t) / 3600} h ${(Number(upProbabilityWad(50_000_000n, 50_000_000n, t, p)) / WAD).toFixed(4)}`).join(", ");
  console.log(`${label}: variance ${((Number(p.variancePerSecWad) * 86_400) / WAD).toFixed(4)} a day, changes ${((Number(p.changesPerSecWad) * 3_600) / WAD).toFixed(3)} an hour, drift ${((Number(p.driftPerSecWad) * 86_400) / WAD).toFixed(4)} a day; Up at the money ${atMoney}`);
};
show(ext ? "in force" : "in force (no extension yet: today's constants)", fairWad);
const defaults = args.includes("--defaults");
const [v, c, d] = [num("--variance-per-day"), num("--changes-per-hour"), num("--drift-per-day")];
if (!defaults && v === null && c === null && d === null) process.exit(0);
if (!ext) {
  console.log("the registry has no extension yet: bun scripts/extend-state.ts --send");
  process.exit(1);
}
const stored = ext.stored;
const next = defaults
  ? { variancePerSecWad: 0n, changesPerSecWad: 0n, driftPerSecWad: 0n }
  : {
      variancePerSecWad: v === null ? stored.variancePerSecWad : BigInt(Math.round((v * WAD) / 86_400)),
      changesPerSecWad: c === null ? stored.changesPerSecWad : BigInt(Math.round((c * WAD) / 3_600)),
      driftPerSecWad: d === null ? stored.driftPerSecWad : BigInt(Math.round((d * WAD) / 86_400)),
    };
show("would be", fairParamsFromExt(next.variancePerSecWad, next.changesPerSecWad, next.driftPerSecWad));
if (!args.includes("--send")) {
  console.log("nothing sent; add --send");
  process.exit(0);
}
const sig = await asAdmin("fair-value parameters", async (admin) => [await tredio.getSetFairParamsInstructionAsync({ registry, admin, ...next })]);
console.log(`fair-value parameters set: ${sig}`);
