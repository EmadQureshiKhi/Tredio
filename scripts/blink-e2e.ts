#!/usr/bin/env bun
/**
 * A trend's Blink end to end on devnet, as a Blink client and a wallet run it: a new wallet (funded
 * with a little devnet SOL) reads the action, asks for an Up trade, signs and sends the transaction it
 * gets back (which opens the wallet's Tredio account, draws test USDC from the faucet, deposits and
 * buys), reads the follow-up card, then asks for a 2x long from the account it now has.
 *
 *   bun scripts/blink-e2e.ts [--api https://api.tredio.bid] [--trend <identifier>]
 *   bun scripts/blink-e2e.ts --local [--trend <identifier>]      the routes in this process (backend/src/api/blinks.ts)
 *
 * FUNDER_KEYPAIR (default ~/.config/tredio-solana/devnet/funding.json) pays the new wallet's 0.03 SOL;
 * the new wallet's account is labelled a demo account with ADMIN_KEYPAIR (default the deployer). Prints
 * each step and an explorer link per transaction; exits 1 on the first failure. Devnet only.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { address, generateKeyPairSigner, getBase64EncodedWireTransaction, getTransactionDecoder, lamports, signTransaction } from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { createRpc, keysFrom, loadKeypair, pdas, send, tredio } from "@tredio/sdk";

const args = process.argv.slice(2);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet");
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const fail = (msg: string): never => {
  console.error(`FAIL  ${msg}`);
  process.exit(1);
};

// The Blink routes over HTTP, or in this process against devnet.
let call: (path: string, init?: RequestInit) => Promise<Response>;
if (args.includes("--local")) {
  const { blinkRoutes, SolanaBlinkChain } = await import("../backend/src/api/blinks");
  const deployment = JSON.parse(await Bun.file(join(import.meta.dir, "../deployments/devnet.json")).text());
  const api = "https://api.tredio.bid";
  const trends = async () => ((await (await fetch(`${api}/v1/trends`)).json()) as { trends: Array<{ identifier: string; number: number; slot: number | null; status: string; index: number; updatedAt: number; displayName?: string; name?: string }> }).trends.map((t) => ({ ...t, status: t.status === "active" ? "Active" : t.status === "cooling" ? "Cooling" : "Retired" }));
  const chain = new SolanaBlinkChain(rpc, {
    trends,
    name: async (id) => (await trends()).find((t) => t.identifier === id)?.displayName ?? id,
    usdcMint: address(deployment.accounts.usdcMint),
    lookupTable: address(deployment.accounts.lookupTable),
    faucetDailyLimit: BigInt(deployment.params.faucetDailyLimit),
    config: address(deployment.accounts.config),
    registry: address(deployment.accounts.registry),
  });
  const routes = blinkRoutes({ chain, cluster: "devnet", registry: address(deployment.accounts.registry), usdcMint: address(deployment.accounts.usdcMint), appUrl: "https://app.tredio.bid" });
  call = (path, init) => Promise.resolve(routes.request(path.replace(/^\/v1\/actions/, ""), init));
  console.log("routes: in this process, reading devnet");
} else {
  const api = (value("--api") ?? "https://api.tredio.bid").replace(/\/$/, "");
  call = (path, init) => fetch(`${api}${path}`, init);
  console.log(`routes: ${api}`);
}

// 1. A trend with buttons.
const live = ((await (await fetch("https://api.tredio.bid/v1/trends")).json()) as { trends: Array<{ identifier: string; status: string }> }).trends.filter((t) => t.status === "active").map((t) => t.identifier);
const candidates = value("--trend") ? [value("--trend")!] : live;
let trend = "";
type Action = { title: string; links?: { actions: Array<{ label: string; href: string }> } };
let action: Action | null = null;
for (const id of candidates) {
  const res = await call(`/v1/actions/trend/${encodeURIComponent(id)}`);
  const a = (await res.json()) as Action;
  if (res.ok && a.links?.actions.some((x) => x.label.startsWith("Up"))) {
    trend = id;
    action = a;
    break;
  }
}
if (!action) fail("no live trend offers Up and Down now");
console.log(`ok    GET action: "${action!.title}" with ${action!.links!.actions.map((x) => x.label).join(" | ")}`);

// 2. A new wallet with a little SOL.
const wallet = await generateKeyPairSigner();
const funder = await loadKeypair(process.env.FUNDER_KEYPAIR ?? join(KEYS, "funding.json"));
const funded = await send(rpc, funder, [getTransferSolInstruction({ source: funder, destination: wallet.address, amount: lamports(30_000_000n) })]);
console.log(`ok    new wallet ${wallet.address} funded with 0.03 SOL: ${explorer(funded.signature)}`);

/** Posts a trade, signs what comes back as the wallet would, sends it, and reads the follow-up card. */
async function trade(href: string): Promise<string> {
  const res = await call(href, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: wallet.address }) });
  const body = (await res.json()) as { type?: string; transaction?: string; message?: string; links?: { next?: { href: string } } };
  if (!res.ok || body.type !== "transaction" || !body.transaction) fail(`POST ${href}: ${res.status} ${body.message ?? JSON.stringify(body)}`);
  console.log(`ok    POST ${href.split("?")[0]!.split("/").pop()}: ${body.message}`);
  const tx = getTransactionDecoder().decode(Buffer.from(body.transaction!, "base64"));
  const signed = await signTransaction([wallet.keyPair], tx);
  const wire = getBase64EncodedWireTransaction(signed);
  const sig = await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  for (let i = 0; i < 40; i++) {
    const { value: [s] } = await rpc.getSignatureStatuses([sig]).send();
    if (s?.err) fail(`the transaction failed: ${JSON.stringify(s.err)} ${explorer(sig)}`);
    if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") break;
    await Bun.sleep(1_000);
  }
  console.log(`ok    signed by the wallet and confirmed: ${explorer(sig)}`);
  const next = await call(body.links!.next!.href, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: wallet.address, signature: sig }) });
  const done = (await next.json()) as { type?: string; title?: string; description?: string };
  if (done.type !== "completed") fail(`the follow-up card: ${JSON.stringify(done)}`);
  console.log(`ok    follow-up card: "${done.title}": ${done.description}`);
  return done.title ?? "";
}

// 3. Up for 5 USDC: one transaction opens the account, draws, deposits and buys.
const up = action!.links!.actions.find((x) => x.label.startsWith("Up"))!;
const held = await trade(up.href);
if (!/^You hold [\d.,]+ Up$/.test(held)) fail(`expected to hold Up, the card says "${held}"`);
const account = await pdas.walletAccount(wallet.address);
const acct = await tredio.fetchTradingAccount(rpc, account, { commitment: "confirmed" });
if (acct.data.wallet !== wallet.address) fail("the account is not owned by the wallet");
console.log(`ok    the wallet owns Tredio account ${account}, holding ${(Number(acct.data.usdc) / 1e6).toFixed(2)} USDC besides its Up`);

// 4. A 2x long from the account it now has.
const long = action!.links!.actions.find((x) => x.label.startsWith("Long"));
if (long) {
  const title = await trade(long.href.replace(/amount=\d+/, "amount=2"));
  if (!/^Long 2x (requested|open)$/.test(title)) fail(`expected a long, the card says "${title}"`);
} else console.log("skip  no Long button: perp opens are paused, or the trend has no perp market");

// 5. A demo label, so the site tags the account as the team's test account.
const admin = await loadKeypair(process.env.ADMIN_KEYPAIR ?? join(KEYS, "deployer.json"));
const labelled = await send(rpc, admin, [await tredio.getSetLabelInstructionAsync({ authority: admin, account, label: 2 })]).catch((e: Error) => ({ signature: `not labelled: ${e.message.slice(0, 80)}` }));
console.log(`ok    account labelled demo: ${labelled.signature.startsWith("not") ? labelled.signature : explorer(labelled.signature)}`);
console.log(`blink: ${trend} works end to end`);
