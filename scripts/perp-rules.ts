/**
 * The perps pool's extension (programs/tredio/src/instructions/pool.rs): its aggregates, the insurance
 * fund and the perp rules. Shows, per slot, whether every open position is counted; registers positions
 * filled before the aggregates began and reconciles their slots (anyone may, the deployer pays; the
 * keeper does the same on its own); and sets the rules through the admin (scripts/lib/admin.ts).
 *
 *   bun scripts/perp-rules.ts                                    status
 *   bun scripts/perp-rules.ts --register [--send]                count the positions from before, reconcile the slots
 *   bun scripts/perp-rules.ts --haircut on|off --open-fills on|off --insurance-bps N [--send]
 *   bun scripts/perp-rules.ts --reset [--send]                   start the aggregates over (after a rollback): a new epoch, the haircut off
 *
 * The program turns the haircut on only once every slot listed before the aggregates began is
 * reconciled. The insurance share is out of the protocol's share of each perp fee, at most 2,500 bps.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, fetchEncodedAccount } from "@solana/kit";
import { countMarker, createRpc, failureLine, fetchRegistryWithExtension, keysFrom, loadKeypair, pdas, poolExtensionOf, programAccounts, RULE_HAIRCUT, RULE_OPEN_FILLS, send, tredio } from "@tredio/sdk";
import { asAdmin } from "./lib/admin";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const D = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8"));
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana", CLUSTER);
const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const sending = args.includes("--send");
const rpc = createRpc({ cluster: CLUSTER, heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const registry = D.accounts.registry as Address;
const usdc = (u: bigint) => (Number(u) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });

async function status() {
  const pool = await fetchEncodedAccount(rpc, await pdas.pool(), { commitment: "confirmed" });
  if (!pool.exists) throw new Error("no pool");
  const ext = poolExtensionOf(pool.data as Uint8Array);
  const { data: reg } = await fetchRegistryWithExtension(rpc, registry);
  const [markets, positions] = await Promise.all([
    programAccounts(rpc, tredio.PERP_MARKET_DISCRIMINATOR, tredio.getPerpMarketDecoder()),
    programAccounts(rpc, tredio.PERP_POSITION_DISCRIMINATOR, tredio.getPerpPositionDecoder()),
  ]);
  return { ext, reg, markets, positions: positions.filter((p) => p.data.state === 1 || p.data.state === 2) };
}

let s = await status();
if (!s.ext) {
  console.log("the pool has no extension yet: bun scripts/extend-state.ts --send");
  process.exit(args.length ? 1 : 0);
}
const e = s.ext;
console.log(`rules: haircut ${e.rules & RULE_HAIRCUT ? "on" : "off"}, opens that always fill ${e.rules & RULE_OPEN_FILLS ? "on" : "off"}; insurance ${usdc(e.insurance)} USDC (${e.insuranceFeeBps} bps of each fee); deficit ${usdc(e.deficit)} USDC`);
console.log(`aggregates since ${new Date(Number(e.since) * 1000).toISOString()} (epoch ${e.epoch}, trends from ${e.sinceNumber}): ${e.counted} positions counted, ${e.haircuts} closes paid short`);
const legacy = s.positions.filter((p) => p.data.openedAt <= e.since);
const markers = await tredio.fetchAllMaybePerpCounted(rpc, await Promise.all(legacy.map((p) => countMarker(p.address))));
const unregistered = legacy.filter((_, i) => !markers[i]!.exists || markers[i]!.data.epoch !== e.epoch);
console.log(`positions from before the aggregates: ${legacy.length}, not counted in this epoch: ${unregistered.length}`);
const slots = s.reg.slots.map((t, i) => ({ t, i })).filter(({ t }) => t.status !== 0 && BigInt(t.number) < e.sinceNumber);
const unreconciled = slots.filter(({ t, i }) => e.slots[i]!.reconciled !== t.number);
console.log(`slots listed before the aggregates: ${slots.length}, not reconciled: ${unreconciled.map(({ t, i }) => `${i} (trend ${t.number})`).join(", ") || "none"}`);

if (args.includes("--register")) {
  if (!sending) {
    console.log("nothing sent; add --send to register and reconcile");
    process.exit(0);
  }
  const payer = await loadKeypair(process.env.PAYER_KEYPAIR ?? join(KEYS, "deployer.json"));
  // The keeper registers and reconciles too: a position it counted first is skipped; a slot whose positions are
  // not all counted yet is left for a later run (or the keeper).
  const tryOne = async (what: string, ixs: Parameters<typeof send>[2], done: RegExp) => {
    try {
      console.log(`  ${what}: ${(await send(rpc, payer, ixs)).signature}`);
    } catch (e) {
      const line = failureLine(e);
      if (!done.test(line)) throw e;
      console.log(`  ${what}: skipped (${line.split(":")[0]})`);
    }
  };
  for (const p of unregistered) {
    const ix = await tredio.getRegisterPositionInstructionAsync({ market: await pdas.perpMarket(p.data.trendNumber), position: p.address, payer });
    await tryOne(`counted ${p.address}`, [ix], /AlreadyCounted/);
  }
  for (const { t, i } of unreconciled) {
    const ix = await tredio.getReconcilePerpsInstructionAsync({ registry, market: await pdas.perpMarket(t.number), slot: i });
    await tryOne(`reconciled slot ${i} (trend ${t.number})`, [ix], /NotReconciled/);
  }
  process.exit(0);
}

if (args.includes("--reset")) {
  if (!sending) {
    console.log("nothing sent; add --send to start the aggregates over");
    process.exit(0);
  }
  console.log(`reset: ${await asAdmin("perp aggregates reset", async (admin) => [await tredio.getResetPerpAggregatesInstructionAsync({ registry, admin })])}`);
  process.exit(0);
}

const on = (name: string, bit: bigint) => (opt(name) === undefined ? e.rules & bit : opt(name) === "on" ? bit : 0n);
const rules = on("--haircut", RULE_HAIRCUT) | on("--open-fills", RULE_OPEN_FILLS);
const insuranceFeeBps = opt("--insurance-bps") === undefined ? e.insuranceFeeBps : BigInt(opt("--insurance-bps")!);
if (rules === e.rules && insuranceFeeBps === e.insuranceFeeBps) process.exit(0);
if (rules & RULE_HAIRCUT && unreconciled.length) {
  console.log("the haircut needs every slot reconciled first: bun scripts/perp-rules.ts --register --send");
  process.exit(1);
}
console.log(`\nset: haircut ${rules & RULE_HAIRCUT ? "on" : "off"}, opens that always fill ${rules & RULE_OPEN_FILLS ? "on" : "off"}, insurance ${insuranceFeeBps} bps`);
if (!sending) {
  console.log("nothing sent; add --send");
  process.exit(0);
}
console.log(`rules set: ${await asAdmin("perp rules", async (admin) => [await tredio.getSetPerpRulesInstructionAsync({ registry, admin, rules, insuranceFeeBps })])}`);
