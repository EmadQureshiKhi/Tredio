// A devnet trial of the executor end to end: a fresh wallet opens a sponsored trading account with
// a backend ticket, draws test USDC and deposits it, and grants a session to a trial executor key;
// a grant and a rule go into a scratch schema of the local database; the executor (this app, with a
// local sponsor) runs until its rule's perp is requested, filled by the keeper, held to its time
// limit and closed; then the wallet revokes the session and the executor ends the grant and pauses
// the rule. The oracle and keeper must be running (internal/stack/run.ts). Prints every signature.
//   DATABASE_URL=... HELIUS_API_KEYS=... bun scripts/devnet-trial.ts <scratch dir>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, generateKeyPairSigner, getAddressEncoder, type KeyPairSigner } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { createRpc, faucet, Identifiers, inlineSignatureInstruction, keysFrom, loadKeypair, loadOrCreateKeypair, pdas, readRegistry, seedOf, send, signEd25519, ticketMessage, tredio, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import postgres from "postgres";
import { applySchema } from "../../../backend/src/db";

const APP = join(import.meta.dir, "..");
const ROOT = join(APP, "../..");
const scratch = process.argv[2];
if (!scratch) throw new Error("usage: bun scripts/devnet-trial.ts <scratch dir outside the repository>");
mkdirSync(scratch, { recursive: true });
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet");
const dbUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (!dbUrl) throw new Error("set DATABASE_URL");
const heliusKeys = keysFrom(process.env.HELIUS_API_KEYS);
const deployment = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8"));
const rpc = createRpc({ cluster: "devnet", heliusKeys });
const registry = deployment.accounts.registry as Address;
const mint = deployment.accounts.usdcMint as Address;
const USDC = 1_000_000n;
const now = () => Math.floor(Date.now() / 1000);
const link = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const step = (name: string, sig: string) => console.log(`${name.padEnd(36)} ${link(sig)}`);
const sol = async (a: Address) => Number((await rpc.getBalance(a).send()).value) / 1e9;

const sponsor = await loadKeypair(join(KEYS, "sponsor.json"));
const deployer = await loadKeypair(join(KEYS, "deployer.json"));
const before = { sponsor: await sol(sponsor.address), deployer: await sol(deployer.address) };
console.log(`SOL before: sponsor ${before.sponsor}, deployer ${before.deployer}`);

async function run(name: string, ixs: Parameters<typeof send>[2], computeUnits = 200_000) {
  const sent = await send(rpc, sponsor, ixs, { computeUnits });
  step(name, sent.signature);
}

// 1. The trend: a fresh, active one whose recent checkpoints moved, and a threshold half that move.
const reg = await readRegistry(rpc, registry, new Identifiers(rpc), now());
const pool = await tredio.fetchPool(rpc, await pdas.pool());
console.log(`pool cash ${Number(pool.data.cash) / 1e6} USDC`);
let pick: { id: string; windowMin: number; change: number; index: number } | null = null;
for (const t of reg.trends) {
  if (t.status !== "active" || now() - t.updated_at > reg.params.stalenessLimit - 60) continue;
  const s = reg.raw.slots[t.slot]!;
  const hist = Array.from({ length: s.historyLen }, (_, k) => s.history[(s.historyHead + k) % s.history.length]!).map((c) => ({ t: Number(c.at), v: Number(c.index) / 1e6 }));
  const at = (sec: number) => [...hist].reverse().find((p) => p.t <= sec)?.v ?? null;
  for (const windowMin of [5, 10, 15, 30, 60]) {
    const a = at(now() - windowMin * 60);
    const b = at(now());
    if (a && b && Math.abs(b / a - 1) > 0.0005) {
      pick = { id: t.id, windowMin, change: (b / a - 1) * 100, index: t.index / 1e6 };
      break;
    }
  }
  if (pick) break;
}
if (!pick) throw new Error("no fresh trend moved recently; run the oracle (internal/stack/run.ts) and try again");
const side = pick.change > 0 ? "long" : "short";
const threshold = Number((pick.change / 2).toFixed(4));
console.log(`trend ${pick.id}: index ${pick.index}, ${pick.change.toFixed(3)}% over ${pick.windowMin} min; rule fires at ${threshold}%, ${side}`);

// 2. A wallet's sponsored account (the backend's ticket), test USDC, and a session for the trial executor key.
const wallet = await generateKeyPairSigner();
const executorKeyPath = join(scratch, "autopilot-session.json");
const executorKey = await loadOrCreateKeypair(executorKeyPath);
const expires = BigInt(now() + 600);
const msg = ticketMessage(TREDIO_PROGRAM_ADDRESS, Uint8Array.from(getAddressEncoder().encode(wallet.address)), expires);
const ticket = inlineSignatureInstruction(signEd25519(seedOf(join(KEYS, "ticket-signer.json")), msg), msg);
await run("open a sponsored account", [ticket, await tredio.getOpenWalletAccountInstructionAsync({ wallet, payer: sponsor, ticketExpires: expires })], 120_000);
const account = await pdas.walletAccount(wallet.address);
await run("faucet: 20 test USDC", [await faucet.getDripInstructionAsync({ wallet, payer: sponsor, amount: 20n * USDC })], 150_000);
const [ata] = await findAssociatedTokenPda({ owner: wallet.address, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
await run("deposit 20 USDC", [await tredio.getDepositInstructionAsync({ account, source: ata, depositor: wallet, amount: 20n * USDC })], 100_000);
const ALLOWED = (1 << 4) | (1 << 2) | (1 << 3) | (1 << 1);
const validUntil = now() + 86_400;
await run("grant Autopilot a session", [
  await tredio.getOwnerCallInstructionAsync({ account, signer: wallet, action: { __kind: "GrantSession", fields: [{ session: executorKey.address, expires: BigInt(validUntil), allowed: ALLOWED, dailyCap: 15n * USDC }] } }),
], 80_000);
console.log(`account ${account}, executor key ${executorKey.address}`);

// 3. A scratch schema with the grant and a rule that holds for two minutes.
const schema = `autopilot_trial_${Date.now().toString(36)}`;
const admin = postgres(dbUrl, { max: 1, onnotice: () => {} });
await admin.unsafe(`CREATE SCHEMA ${schema}`);
const sql = postgres(dbUrl, { max: 2, prepare: false, onnotice: () => {}, connection: { search_path: schema } });
await applySchema(sql as never);
const [cur] = await sql<{ s: string }[]>`SELECT current_schema() AS s`;
if (cur?.s !== schema) throw new Error(`writing to ${cur?.s}, not the scratch schema`);
await sql`INSERT INTO autopilot_grants (owner, session_key, status, valid_until, allowed, daily_cap) VALUES (${account}, ${executorKey.address}, 'active', ${validUntil}, ${ALLOWED}, ${15_000_000})`;
const rule = {
  name: "devnet trial",
  trend: pick.id,
  entry: { attentionChangePct: threshold, windowMin: pick.windowMin, minIndex: 0, smartMoney: "any", side },
  size: { marginUsdc: 5, leverage: 2 },
  exits: { stopLossPct: 30, takeProfitPct: 50, maxHoldMin: 2 },
  limits: { maxPositionUsdc: 20, maxDailyLossUsdc: 10, cooldownMin: 120 },
};
const [inserted] = await sql<{ id: string }[]>`INSERT INTO autopilot_rules (owner, rule, rule_hash, status, route) VALUES (${account}, ${sql.json(rule as never)}, 'trial', 'enabled', 'session') RETURNING id`;
const ruleId = inserted!.id;

// 4. A local sponsor and the executor, from a directory without an .env.
const env = { ...process.env, HELIUS_API_KEYS: heliusKeys.join(","), SOLANA_CLUSTER: "devnet" };
const relayer = Bun.spawn(["bun", join(ROOT, "apps/relayer/src/index.ts")], { cwd: scratch, env: { ...env, PORT: "4101", SPONSOR_KEYPAIR: join(KEYS, "sponsor.json") }, stdout: Bun.file(join(scratch, "relayer.log")), stderr: Bun.file(join(scratch, "relayer.err")) });
await Bun.sleep(1500);
const executor = Bun.spawn(["bun", join(APP, "src/index.ts")], {
  cwd: scratch,
  env: { ...env, PORT: "4401", DATABASE_URL: dbUrl, DATABASE_SCHEMA: schema, AUTOPILOT_SESSION_KEYPAIR: executorKeyPath, AUTOPILOT_SPONSOR_URL: "http://localhost:4101", TICK_SEC: "10" },
  stdout: Bun.file(join(scratch, "executor.log")),
  stderr: Bun.file(join(scratch, "executor.err")),
});

const until = async <T>(what: string, check: () => Promise<T | null | undefined | false>, timeoutSec: number): Promise<T> => {
  const end = now() + timeoutSec;
  while (now() < end) {
    const v = await check();
    if (v) return v;
    await Bun.sleep(5_000);
  }
  throw new Error(`timed out waiting for ${what}`);
};
const orderRows = () => sql<{ id: string; action: string; status: string; signature: string | null; error: string | null; fill_price: number | null }[]>`SELECT id, action, status, signature, error, fill_price FROM autopilot_orders ORDER BY id`;
try {
  const opened = await until("the opening request", async () => (await orderRows()).find((o) => o.action === "open" && o.signature), 240);
  step("executor requests the perp open", opened.signature!);
  const filled = await until("the keeper's fill", async () => (await orderRows()).find((o) => o.id === opened.id && o.status !== "sent"), 420);
  console.log(`open order ${filled.status}${filled.fill_price ? ` at ${filled.fill_price}` : ""}${filled.error ? `: ${filled.error}` : ""}`);
  const pos = (await sql<{ perp_seq: string; entry_price: number | null; margin_usdc: number }[]>`SELECT perp_seq, entry_price, margin_usdc FROM autopilot_positions ORDER BY id LIMIT 1`)[0]!;
  if (filled.status === "filled") {
    const opens = await rpc.getSignaturesForAddress(await pdas.perpPosition(account, BigInt(pos.perp_seq)), { limit: 5 }).send();
    step("keeper fills the open", [...opens].reverse()[1]?.signature ?? "?");
    const closing = await until("the time-limit close", async () => (await orderRows()).find((o) => o.action === "close" && o.signature), 300);
    step("executor requests the close", closing.signature!);
    const closed = await until("the close fill", async () => (await orderRows()).find((o) => o.id === closing.id && o.status !== "sent"), 420);
    const p = (await sql<{ status: string; exit_price: number | null; pnl_usdc: number | null; close_reason: string | null }[]>`SELECT status, exit_price, pnl_usdc, close_reason FROM autopilot_positions ORDER BY id LIMIT 1`)[0]!;
    console.log(`close order ${closed.status}; position ${p.status} (${p.close_reason}) at ${p.exit_price}, pnl ${p.pnl_usdc?.toFixed(6)} USDC`);
    const audit = await sql<{ detail: { signature?: string } }[]>`SELECT detail FROM autopilot_audit WHERE event = 'order_filled' AND detail->>'action' = 'close'`;
    if (audit[0]?.detail.signature) step("keeper fills the close", audit[0].detail.signature);
  }

  // 5. The owner revokes the session; the executor ends the grant and pauses the rule.
  await run("wallet revokes the session", [await tredio.getOwnerCallInstructionAsync({ account, signer: wallet, action: { __kind: "RevokeSession", session: executorKey.address } })], 80_000);
  const g = await until("the grant to end", async () => (await sql<{ status: string }[]>`SELECT status FROM autopilot_grants WHERE status <> 'active'`)[0], 90);
  const r = (await sql<{ status: string; status_reason: string }[]>`SELECT status, status_reason FROM autopilot_rules WHERE id = ${ruleId}`)[0]!;
  const ended = (await sql<{ detail: unknown }[]>`SELECT detail FROM autopilot_audit WHERE event = 'grant_ended'`)[0];
  console.log(`grant ${g.status}; rule ${r.status}: ${r.status_reason}`);
  console.log(`audit grant_ended: ${JSON.stringify(ended?.detail)}`);
  writeFileSync(join(scratch, "audit.json"), JSON.stringify(await sql`SELECT at, event, detail FROM autopilot_audit ORDER BY id`, null, 2));
} finally {
  executor.kill();
  relayer.kill();
  await sql.end();
  await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
  console.log(`dropped ${schema}`);
  const after = { sponsor: await sol(sponsor.address), deployer: await sol(deployer.address) };
  console.log(`SOL after: sponsor ${after.sponsor} (${(after.sponsor - before.sponsor).toFixed(6)}), deployer ${after.deployer} (${(after.deployer - before.deployer).toFixed(6)})`);
}
process.exit(0);
