/**
 * Paid private signals on Solana devnet, as the app does them, against a running API and sponsor:
 *   1. a leader and a buyer, each a wallet with a trading account (opened once; the deployer pays
 *      that rent here, as setup) and no SOL;
 *   2. the leader signs in, links a caller identity (the identity signs the link, the wallet
 *      approves it) and opens a channel with a price, a period and a reveal delay;
 *   3. the leader's identity signs a signal; the API commits its hash on chain in a memo before it
 *      stores it sealed under the week's viewing key;
 *   4. the buyer is refused the viewing keys (402, with the price, the account to pay and the memo),
 *      draws test USDC and deposits the price into the leader's account beside that memo in one
 *      transaction the sponsor pays for, claims early access, and opens the sealed signal.
 *
 *   API_URL=http://localhost:4000 SPONSOR_URL=http://localhost:4100 bun scripts/signals-demo.ts [trend]
 *
 * The wallets and the identity are keypair files in ~/.config/tredio-solana/devnet (made on first
 * run, never printed), so a second run uses the same ones. Devnet only: the test USDC has no value.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { type Address, createKeyPairSignerFromBytes, type Instruction, type KeyPairSigner } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { channelMessage, openSignal, signalCommitment, signalMessage } from "@tredio/autopilot";
import { createSender } from "@tredio/mcp";
import { approvalMessage, createRpc, faucet, keysFrom, loadKeypair, ownerApprovalDigest, ownerRequests, pdas, send, tredio } from "@tredio/sdk";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8")) as { accounts: { usdcMint: Address } };
const API = (process.env.API_URL ?? "http://localhost:4000").replace(/\/+$/, "");
const SPONSOR = (process.env.SPONSOR_URL ?? "http://localhost:4100").replace(/\/+$/, "");
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet");
const heliusFile = join(ROOT, "internal/keys/helius-devnet.txt");
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS).concat(existsSync(heliusFile) ? readFileSync(heliusFile, "utf8").split("\n").filter(Boolean) : []) });
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address;
const USDC = 1_000_000n;
const PRICE = 1n * USDC;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const txUrl = (s: string) => `https://explorer.solana.com/tx/${s}?cluster=devnet`;
const nowSec = () => Math.floor(Date.now() / 1000);
function fail(why: string): never {
  console.error(`signals demo failed: ${why}`);
  process.exit(1);
}

/** A keypair file kept with the other devnet keys, made once (chmod 600) and never printed. */
async function keyFile(name: string): Promise<{ signer: KeyPairSigner; seed: Uint8Array }> {
  const file = join(KEYS, `${name}.json`);
  if (!existsSync(file)) {
    const seed = randomBytes(32);
    writeFileSync(file, JSON.stringify([...seed, ...ed25519.getPublicKey(seed)]));
    chmodSync(file, 0o600);
  }
  const bytes = Uint8Array.from(JSON.parse(readFileSync(file, "utf8")) as number[]);
  return { signer: await createKeyPairSignerFromBytes(bytes), seed: bytes.slice(0, 32) };
}
const sign = (seed: Uint8Array, message: string) => Buffer.from(ed25519.sign(new TextEncoder().encode(message), seed)).toString("base64");

async function api<T>(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API}/v1${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}
async function ok<T>(what: string, r: Promise<{ status: number; body: T }>): Promise<T> {
  const { status, body } = await r;
  if (status >= 300) fail(`${what}: ${status} ${JSON.stringify(body)}`);
  return body;
}

interface Person {
  wallet: KeyPairSigner;
  seed: Uint8Array;
  account: Address;
  token: string;
}

/** A wallet with a trading account, signed in to the API. */
async function person(name: string, setupPayer: KeyPairSigner): Promise<Person> {
  const { signer: wallet, seed } = await keyFile(`signals-${name}`);
  const account = await pdas.walletAccount(wallet.address);
  if (!(await tredio.fetchMaybeTradingAccount(rpc, account)).exists) {
    const sent = await send(rpc, setupPayer, [await tredio.getOpenWalletAccountInstructionAsync({ wallet, payer: setupPayer, ticketExpires: 0n })]);
    log(`   ${name}: opened ${account} for wallet ${wallet.address}: ${txUrl(sent.signature)}`);
  }
  const issuedAt = nowSec();
  const message = `Tredio sign-in\ndomain: tredio.bid\naccount: ${account}\nkey: ${wallet.address}\nissued: ${issuedAt}`;
  const { token } = await ok<{ token: string }>(`${name} sign-in`, api("POST", "/auth/session", { account, signer: wallet.address, issuedAt, signature: sign(seed, message) }));
  return { wallet, seed, account, token };
}

/** Sends instructions signed by `p`'s wallet with the sponsor paying the fee. */
async function sponsored(p: Person, ixs: Instruction[], what: string): Promise<string> {
  const sender = await createSender({ rpc, session: p.wallet, sponsorUrl: SPONSOR, computeUnits: 120_000 });
  const sent = await sender.send(ixs);
  if (!sent.ok) fail(`${what}: ${sent.error?.message ?? "refused"}`);
  return sent.signature;
}

// 1. The two people.
const deployer = await loadKeypair(join(KEYS, "deployer.json"));
log("1. a leader and a buyer, each a wallet with a trading account");
const leader = await person("leader", deployer);
const buyer = await person("buyer", deployer);
const identity = await keyFile("signals-caller");
const caller = identity.signer.address;
for (const p of [leader, buyer]) log(`   ${p === leader ? "leader" : "buyer"} ${p.account}: wallet holds ${Number((await rpc.getBalance(p.wallet.address).send()).value) / 1e9} SOL`);

// 2. Link the caller identity (it signs, the wallet approves) and open the channel.
const linkedTo = (await api<{ caller?: { linkedAccount?: string | null } }>("GET", `/callers/${caller}?optional=1`)).body.caller?.linkedAccount ?? null;
if (linkedTo !== leader.account) {
  const challenge = await ok<{ nonce: string; expiresAt: number; cluster: "devnet" | "mainnet" }>("approval nonce", api("POST", "/owner-approvals", { action: "link-identity" }, leader.token));
  const digest = ownerApprovalDigest({ cluster: challenge.cluster, account: leader.account, request: ownerRequests.linkIdentity(caller), nonce: challenge.nonce, expiresAt: challenge.expiresAt });
  const issuedAt = nowSec();
  await ok("link", api("POST", "/callers/link", { identity: caller, account: leader.account, issuedAt, identitySignature: sign(identity.seed, `Tredio link\nidentity: ${caller}\naccount: ${leader.account}\nissued: ${issuedAt}`), approval: { kind: "wallet", nonce: challenge.nonce, signature: sign(leader.seed, approvalMessage(digest)) } }));
}
log(`2. caller identity ${caller} is linked to the leader's account`);
const terms = { priceUsdc: PRICE.toString(), periodDays: 30, revealDelaySec: 3600, issuedAt: nowSec() };
await ok("channel", api("PUT", "/signals/channel", { caller, ...terms, signature: sign(identity.seed, channelMessage(terms)) }));
log(`   channel open: ${Number(PRICE) / 1e6} USDC for ${terms.periodDays} days, public ${terms.revealDelaySec / 60} minutes after each signal`);

// 3. A signal, committed on chain before it is stored.
const trend = process.argv[2] ?? ((await (await fetch(`${API}/v1/trends`)).json()) as { trends: Array<{ identifier: string; status: string }> }).trends.find((t) => t.status === "active")?.identifier ?? fail("no live trend");
const fields = { kind: "open" as const, market: trend, side: "long" as const, marginUsdc: 10, leverage: 2, note: `Attention on ${trend} keeps building`, issuedAt: nowSec() };
const posted = await ok<{ signal: { id: number; commitment: string; commitTx: string; revealAt: number; epoch: number } }>(
  "signal",
  api("POST", "/signals", { caller, signal: { kind: fields.kind, market: fields.market, side: fields.side, marginUsdc: fields.marginUsdc, leverage: fields.leverage, note: fields.note }, issuedAt: fields.issuedAt, signature: sign(identity.seed, await signalMessage(caller, fields)) }),
);
if (posted.signal.commitment !== (await signalCommitment(caller, fields))) fail("the API committed another hash than the signed signal's");
const memoTx = await rpc.getTransaction(posted.signal.commitTx as never, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send();
const memoed = (memoTx?.meta?.logMessages ?? []).some((l) => l.includes(`tredio-signal:${posted.signal.commitment}`));
if (!memoed) fail(`the commitment memo is not in ${posted.signal.commitTx}`);
log(`3. signal ${posted.signal.id} (long ${trend}, 10 USDC at 2x) sealed; its hash ${posted.signal.commitment.slice(0, 16)}... is on chain in a memo: ${txUrl(posted.signal.commitTx)}`);
log(`   public at ${new Date(posted.signal.revealAt * 1000).toISOString()}`);

// 4. The buyer: refused, pays, claims, opens (a buyer that already holds access goes straight to opening).
const refused = await api<{ priceUsdc: string; payTo: string; memo: string; expiresAt?: number | null }>("GET", `/signals/${caller}/keys`, undefined, buyer.token);
if (refused.status === 200) {
  log(`4. the buyer already holds early access until ${new Date((refused.body.expiresAt ?? 0) * 1000).toISOString()}`);
} else {
  if (refused.status !== 402) fail(`expected 402 for the viewing keys, got ${refused.status}`);
  const { priceUsdc, payTo, memo } = refused.body;
  log(`4. buyer asks for the viewing keys -> 402: deposit ${Number(priceUsdc) / 1e6} USDC into ${payTo} with memo ${memo}`);
  const [buyerUsdc] = await findAssociatedTokenPda({ owner: buyer.wallet.address, mint: D.accounts.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const balance = BigInt((await rpc.getTokenAccountBalance(buyerUsdc, { commitment: "confirmed" }).send().catch(() => null))?.value.amount ?? "0");
  // The sponsor pays for a faucet draw only beside a deposit, so a buyer short of USDC draws it in the payment itself.
  const sender = await createSender({ rpc, session: buyer.wallet, sponsorUrl: SPONSOR, computeUnits: 120_000 });
  const drip = balance < BigInt(priceUsdc) ? [await faucet.getDripInstructionAsync({ wallet: buyer.wallet, payer: sender.payer, amount: 5n * USDC })] : [];
  if (drip.length) log("   the buyer draws 5 test USDC from the faucet in the same transaction");
  const memoIx: Instruction = { programAddress: MEMO_PROGRAM, accounts: [], data: new TextEncoder().encode(memo) };
  const deposit = await tredio.getDepositInstructionAsync({ account: payTo as Address, source: buyerUsdc, depositor: buyer.wallet, amount: BigInt(priceUsdc) });
  const paid = await sponsored(buyer, [...drip, deposit, memoIx], "payment");
  log(`   paid: deposit into the leader's account beside the memo, one transaction, fee paid by the sponsor: ${txUrl(paid)}`);
  let claim: { status: number; body: { startsAt?: number; expiresAt?: number; error?: string } } = { status: 0, body: {} };
  for (let i = 0; i < 10; i++) {
    claim = await api("POST", `/signals/${caller}/access`, { tx: paid }, buyer.token);
    if (claim.status !== 409) break;
    await Bun.sleep(2000);
  }
  if (claim.status !== 201) fail(`claim: ${claim.status} ${JSON.stringify(claim.body)}`);
  log(`   early access until ${new Date(claim.body.expiresAt! * 1000).toISOString()}`);
}
const keys = await ok<{ keys: Array<{ epoch: number; key: string }> }>("viewing keys", api("GET", `/signals/${caller}/keys`, undefined, buyer.token));
const feed = await ok<{ signals: Array<{ id: number; epoch: number; iv: string; ciphertext: string; commitment: string; signal: unknown }> }>("feed", api("GET", `/signals?leader=${caller}&limit=5`));
const sealed = feed.signals.find((s) => s.id === posted.signal.id) ?? fail("the signal is not in the feed");
if (sealed.signal !== null) fail("the feed shows the signal in the clear before its reveal");
const key = keys.keys.find((k) => k.epoch === sealed.epoch) ?? fail(`no key for week ${sealed.epoch}`);
const opened = await openSignal(key.key, { iv: sealed.iv, ciphertext: sealed.ciphertext }, sealed.commitment);
log(`   opened with week ${key.epoch}'s key: ${opened.kind} ${opened.side} ${opened.market}, ${opened.marginUsdc} USDC at ${opened.leverage}x, mark ${opened.price}; "${opened.note}"`);
for (const p of [leader, buyer]) log(`   ${p === leader ? "leader" : "buyer"} wallet still holds ${Number((await rpc.getBalance(p.wallet.address).send()).value) / 1e9} SOL`);
