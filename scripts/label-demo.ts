/**
 * Labels trading accounts the team runs, so every screen tags them: 1 is the house market maker,
 * 2 a demo account (the team's bots and test accounts). Judges and users can tell them from people.
 * The label is the program's `set_label`, which only the admin signs; 0 takes a label off again.
 *
 *   bun scripts/label-demo.ts list                     every trading account, its label, owner and age
 *   bun scripts/label-demo.ts set <account>...         label these accounts as demo (2)
 *   bun scripts/label-demo.ts set --e2e                the browser tests' accounts: their wallets' seeds in
 *                                                      frontend/e2e/.state, and every account a test run recorded
 *   bun scripts/label-demo.ts set --label 0 <account>  take the label off
 *
 * ADMIN_KEYPAIR names the admin's keypair file (default ~/.config/tredio-solana/<cluster>/deployer.json).
 * SOLANA_CLUSTER picks the cluster (devnet); HELIUS_API_KEYS adds RPC providers.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { type Address, getAddressDecoder, type Instruction } from "@solana/kit";
import { createRpc, keysFrom, loadKeypair, pdas, programAccounts, send, tredio } from "@tredio/sdk";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const STATE = join(ROOT, "frontend/e2e/.state");
const LABELS: Record<number, string> = { 0: "person", 1: "house", 2: "demo" };
const rpc = createRpc({ cluster: CLUSTER, heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });

const args = process.argv.slice(2);
const [command] = args;
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/** The browser tests' accounts: each test wallet's account, and those a run wrote to created-accounts.txt. */
export async function e2eAccounts(): Promise<Address[]> {
  if (!existsSync(STATE)) return [];
  const out = new Set<Address>();
  for (const f of readdirSync(STATE).filter((n) => n.endsWith(".seed"))) {
    const seed = Uint8Array.from(Buffer.from(readFileSync(join(STATE, f), "utf8").trim(), "hex"));
    out.add(await pdas.walletAccount(getAddressDecoder().decode(ed25519.getPublicKey(seed))));
  }
  const recorded = join(STATE, "created-accounts.txt");
  if (existsSync(recorded)) for (const line of readFileSync(recorded, "utf8").split("\n")) if (line.trim()) out.add(line.trim() as Address);
  return [...out];
}

const accounts = await programAccounts(rpc, tredio.TRADING_ACCOUNT_DISCRIMINATOR, tredio.getTradingAccountDecoder(), undefined, [{ dataSize: tredio.getTradingAccountSize() }]);
const byAddress = new Map(accounts.map((a) => [a.address as string, a.data]));

if (command === "list") {
  const tests = new Set<string>(await e2eAccounts());
  const rows = [...accounts].sort((a, b) => Number(a.data.createdAt) - Number(b.data.createdAt));
  for (const a of rows) {
    const owner = a.data.kind === 0 ? `wallet ${a.data.wallet}` : `passkey ${Buffer.from(a.data.passkey).toString("hex").slice(0, 12)}...`;
    const created = new Date(Number(a.data.createdAt) * 1000).toISOString().slice(0, 16).replace("T", " ");
    console.log(`${a.address}  ${(LABELS[a.data.label] ?? String(a.data.label)).padEnd(6)}  ${created}  ${(Number(a.data.usdc) / 1e6).toFixed(2).padStart(10)} USDC  ${owner}${tests.has(a.address) ? "  (browser tests)" : ""}`);
  }
  console.log(`${accounts.length} trading accounts`);
} else if (command === "set") {
  const label = Number(value("--label") ?? 2);
  if (![0, 1, 2].includes(label)) throw new Error("--label is 0, 1 or 2");
  const named = args.slice(1).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--label");
  const targets = [...new Set([...named, ...(flag("--e2e") ? await e2eAccounts() : [])])] as Address[];
  const todo = targets.filter((t) => byAddress.has(t) && byAddress.get(t)!.label !== label);
  for (const t of targets.filter((t) => !byAddress.has(t))) console.log(`skip ${t}: no trading account there`);
  if (todo.length === 0) {
    console.log(`nothing to change: ${targets.length} account(s) already ${LABELS[label]} or not found`);
  } else {
    const admin = await loadKeypair(process.env.ADMIN_KEYPAIR ?? join(homedir(), `.config/tredio-solana/${CLUSTER}/deployer.json`));
    // A few labels per transaction: each instruction is small, and one failure stops only its batch.
    for (let i = 0; i < todo.length; i += 6) {
      const batch = todo.slice(i, i + 6);
      const ixs: Instruction[] = await Promise.all(batch.map((account) => tredio.getSetLabelInstructionAsync({ account, authority: admin, label })));
      const sent = await send(rpc, admin, ixs);
      console.log(`labelled ${batch.length} as ${LABELS[label]}: ${sent.signature}`);
    }
  }
} else {
  console.log("usage: bun scripts/label-demo.ts list | set [--e2e] [--label 0|1|2] <account>...");
  process.exit(1);
}
