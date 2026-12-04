#!/usr/bin/env bun
/**
 * Looks through devnet's history for any call into the Tredio program made by another program (CPI),
 * where a report, a listing or a passkey request could have passed off signatures over other bytes
 * (the finding the 2026-12-04 release fixed: auth.rs `this_instruction`). Tredio's own clients call it
 * only at the transaction level, so any inner call into it is named here.
 *
 *   bun scripts/cpi-history.ts [--max 200000]
 *
 * It reads every transaction that touched the registry (reports and listings land there, and trades
 * read it), and every transaction of every passkey-owned trading account. Read-only; exits 1 when it
 * finds an inner call into Tredio.
 */
import { join } from "node:path";
import type { Address, Signature } from "@solana/kit";
import { programAccounts, signaturesOf, tredio } from "@tredio/sdk";
import { readRpc } from "./lib/read-rpc";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const D = JSON.parse(await Bun.file(join(ROOT, `deployments/${CLUSTER}.json`)).text()) as { programs: { tredio: Address }; accounts: { registry: Address } };
const args = process.argv.slice(2);
const max = Number(args[args.indexOf("--max") + 1] || 200_000);
const rpc = readRpc(CLUSTER, { maxWaitMs: 180_000 });
const TREDIO = D.programs.tredio;

/** Every signature of `address` that succeeded (a failed transaction changed nothing). */
async function signatures(address: Address): Promise<Signature[]> {
  const out: Signature[] = [];
  for await (const s of signaturesOf(rpc, address, max)) if (!s.err) out.push(s.signature);
  return out;
}

/** The transactions among `sigs` that call Tredio from inside another program. */
async function innerCalls(sigs: Signature[]): Promise<Array<{ signature: Signature; by: string[] }>> {
  const found: Array<{ signature: Signature; by: string[] }> = [];
  const queue = [...new Set(sigs)];
  let done = 0;
  const worker = async () => {
    for (;;) {
      const sig = queue.shift();
      if (!sig) return;
      const tx = await rpc.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send();
      done++;
      if (done % 2000 === 0) console.log(`  ${done} of ${done + queue.length} read`);
      if (!tx?.meta?.innerInstructions?.length) continue;
      const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])].map(String);
      const top = tx.transaction.message.instructions;
      const by: string[] = [];
      for (const group of tx.meta.innerInstructions) {
        if (group.instructions.some((ix) => keys[ix.programIdIndex] === TREDIO)) by.push(keys[top[group.index]!.programIdIndex] ?? "?");
      }
      if (by.length) found.push({ signature: sig, by });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return found;
}

console.log(`Inner calls into Tredio (${CLUSTER}, program ${TREDIO})`);
const registrySigs = await signatures(D.accounts.registry);
console.log(`  registry: ${registrySigs.length} transactions`);
const passkeyAccounts = (await programAccounts(rpc, tredio.TRADING_ACCOUNT_DISCRIMINATOR, tredio.getTradingAccountDecoder(), undefined, [{ dataSize: tredio.getTradingAccountSize() }])).filter((a) => a.data.kind === 1);
const passkeySigs: Signature[] = [];
for (const a of passkeyAccounts) passkeySigs.push(...(await signatures(a.address)));
console.log(`  ${passkeyAccounts.length} passkey accounts: ${passkeySigs.length} transactions`);
const found = await innerCalls([...registrySigs, ...passkeySigs]);
for (const f of found) console.log(`  FOUND  ${f.signature}: Tredio called from ${f.by.join(", ")}`);
console.log(found.length ? `cpi-history: ${found.length} transactions call Tredio from another program` : "cpi-history: no transaction calls Tredio from another program");
process.exit(found.length ? 1 : 0);
