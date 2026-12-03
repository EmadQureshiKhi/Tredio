/**
 * x402 on Solana devnet, end to end, as an agent pays for Tredio's API with no SOL:
 *   1. read the paid resources, then ask for one unpaid and get 402 with the payment requirements;
 *   2. draw test USDC into the payer's wallet from the faucet program, the sponsor paying the fee;
 *   3. pay: the payer signs a USDC transfer to the treasury, Tredio's facilitator (the sponsor)
 *      co-signs as fee payer and settles it, and the API answers with the data and PAYMENT-RESPONSE;
 *   4. read the settlement transaction from the chain and check the transfer's amount and parties.
 *
 *   X402_API=http://localhost:4000 SPONSOR_URL=http://localhost:4100 bun scripts/x402-demo.ts [trend]
 *
 * The payer is X402_PAYER_KEYPAIR, or a demo wallet kept in ~/.config/tredio-solana/devnet
 * (made on first run, never printed). Devnet only: the test USDC has no value.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { type Address, createKeyPairSignerFromBytes, type Signature } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { payAndFetch, X402_NETWORK } from "@tredio/mcp";
import { createRpc, faucet, keysFrom, loadKeypair, send } from "@tredio/sdk";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8")) as { accounts: { usdcMint: Address }; roles: { treasury: Address } };
const API = (process.env.X402_API ?? "http://localhost:4000").replace(/\/+$/, "");
const SPONSOR = (process.env.SPONSOR_URL ?? "http://localhost:4100").replace(/\/+$/, "");
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet");
const heliusFile = join(ROOT, "internal/keys/helius-devnet.txt");
const heliusKeys = keysFrom(process.env.HELIUS_API_KEYS).concat(existsSync(heliusFile) ? readFileSync(heliusFile, "utf8").split("\n").filter(Boolean) : []);
const rpc = createRpc({ cluster: "devnet", heliusKeys });
const rpcUrl = heliusKeys[0] ? `https://devnet.helius-rpc.com/?api-key=${heliusKeys[0]}` : "https://api.devnet.solana.com";
const USDC = 1_000_000n;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const tx = (s: string) => `https://explorer.solana.com/tx/${s}?cluster=devnet`;
function fail(why: string): never {
  console.error(`x402 demo failed: ${why}`);
  process.exit(1);
}

/** The payer's keypair file: X402_PAYER_KEYPAIR, or a demo wallet made once and kept with the other devnet keys. */
function payerFile(): string {
  if (process.env.X402_PAYER_KEYPAIR) return process.env.X402_PAYER_KEYPAIR;
  const file = join(KEYS, "x402-payer.json");
  if (!existsSync(file)) {
    const seed = randomBytes(32);
    writeFileSync(file, JSON.stringify([...seed, ...ed25519.getPublicKey(seed)]));
    chmodSync(file, 0o600);
  }
  return file;
}
const payer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(payerFile(), "utf8")) as number[]));
const [payerUsdc] = await findAssociatedTokenPda({ owner: payer.address, mint: D.accounts.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
const balanceOf = async (a: Address) => BigInt((await rpc.getTokenAccountBalance(a, { commitment: "confirmed" }).send().catch(() => null))?.value.amount ?? "0");
const sol = Number((await rpc.getBalance(payer.address).send()).value) / 1e9;

// 1. The paid resources, then a 402 for the first one.
const info = (await (await fetch(`${API}/v1/x402`)).json()) as { enabled: boolean; network: string; asset: string; payTo: string; resources: Array<{ method: string; path: string; usdc: string }> };
if (!info.enabled) fail(`${API} has no facilitator configured (X402_FACILITATOR_URL)`);
log("paid resources:", info.resources.map((r) => `${r.method} ${r.path} (${r.usdc} USDC)`).join(", "), `| payee ${info.payTo} on ${info.network}`);
if (info.network !== X402_NETWORK.devnet || info.asset !== D.accounts.usdcMint) fail("the API is not on this deployment's devnet USDC");
const trend =
  process.argv[2] ?? ((await (await fetch(`${API}/v1/trends`)).json()) as { trends: Array<{ identifier: string }> }).trends[0]?.identifier ?? fail("no live trend");
const url = `${API}/v1/x402/trends/${encodeURIComponent(trend)}/history`;
const unpaid = await fetch(url);
if (unpaid.status !== 402) fail(`expected 402, got ${unpaid.status}`);
log(`1. GET ${url} -> 402 with ${unpaid.headers.get("payment-required") ? "PAYMENT-REQUIRED" : "no header"}`);
log(`   payer ${payer.address} holds ${sol} SOL`);

// 2. Test USDC into the payer's wallet. The sponsor pays for a faucet draw only beside a deposit into a
// Tredio account (a bare key could otherwise keep the rent of the token account it opens), so the
// team's funding key pays this one draw; the payment itself is still sponsored, through x402.
let have = await balanceOf(payerUsdc);
if (have < USDC) {
  const funder = await loadKeypair(process.env.FUNDER_KEYPAIR ?? join(KEYS, "deployer.json"));
  const drip = await send(rpc, funder, [await faucet.getDripInstructionAsync({ wallet: payer, payer: funder, amount: 10n * USDC })], { computeUnits: 60_000 });
  have = await balanceOf(payerUsdc);
  log(`2. faucet: 10 test USDC to ${payerUsdc}, fee paid by the team's funding key ${funder.address}: ${tx(drip.signature as Signature)}`);
} else {
  log(`2. the payer holds ${Number(have) / 1e6} USDC`);
}
const payeeBefore = await balanceOf((await findAssociatedTokenPda({ owner: info.payTo as Address, mint: D.accounts.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0]);

// 3. Pay and fetch.
const r = await payAndFetch(url, { payer, maxAmount: 50_000n, rpcUrl }, "devnet", D.accounts.usdcMint);
const settlement = r.settlement as { success?: boolean; transaction?: string; payer?: string; network?: string } | null;
if (!r.paid || !settlement?.success || !settlement.transaction) fail(`no settlement: ${JSON.stringify(r.settlement)}`);
const data = r.body as { trend: { identifier: string; index: number }; index: Array<{ t: number; v: number }>; readings: Array<{ source: string }> };
const sources = [...new Set(data.readings.map((x) => x.source))].join(", ") || "none";
log(`3. paid ${r.priceUsdc} USDC; 200 with PAYMENT-RESPONSE ${JSON.stringify(settlement)}`);
log(`   ${data.trend.identifier} at ${data.trend.index} points: ${data.index.length} index checkpoints, ${data.readings.length} readings (${sources})`);

// 4. On chain: the settlement moved exactly the price from the payer's USDC to the treasury's, and the sponsor paid the fee.
const t = await rpc.getTransaction(settlement.transaction as Signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send();
if (!t || t.meta?.err) fail(`settlement ${settlement.transaction} did not land`);
const keys = t.transaction.message.accountKeys as unknown as string[];
const delta = (owner: string) => {
  const pre = t.meta?.preTokenBalances?.find((b) => b.owner === owner && b.mint === D.accounts.usdcMint)?.uiTokenAmount.amount ?? "0";
  const post = t.meta?.postTokenBalances?.find((b) => b.owner === owner && b.mint === D.accounts.usdcMint)?.uiTokenAmount.amount ?? "0";
  return BigInt(post) - BigInt(pre);
};
const price = BigInt(Math.round(Number(r.priceUsdc) * 1e6));
if (delta(payer.address) !== -price || delta(info.payTo) !== price) fail(`the settlement's transfer does not match: payer ${delta(payer.address)}, payee ${delta(info.payTo)}`);
const payeeAfter = await balanceOf((await findAssociatedTokenPda({ owner: info.payTo as Address, mint: D.accounts.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0]);
log(`4. on chain: ${payer.address} -> ${info.payTo} ${Number(price) / 1e6} USDC; fee paid by ${keys[0]}; treasury ${Number(payeeBefore) / 1e6} -> ${Number(payeeAfter) / 1e6} USDC`);
log(`   ${tx(settlement.transaction)}`);
log(`   the payer still holds ${Number((await rpc.getBalance(payer.address).send()).value) / 1e9} SOL`);
