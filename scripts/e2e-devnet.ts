// One full flow on devnet against the deployed programs:
//   a wallet with no SOL opens a sponsored trading account with a backend ticket and grants a
//   session; it draws test USDC from the faucet and deposits it; the oracle signers list a trend and
//   report; the keeper opens a short series and its market; the house account rests an ask; the
//   session mints complete sets, buys Up on the book and opens and closes a perp at the next reports.
// Prints an explorer link for every transaction.
//   bun scripts/e2e-devnet.ts
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, generateKeyPairSigner, getAddressEncoder, type KeyPairSigner } from "@solana/kit";
import { getCreateAccountInstruction } from "@solana-program/system";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  createRpc,
  faucet,
  inlineSignatureInstruction,
  keysFrom,
  listingBytes,
  loadKeypair,
  MARKET_SPACE,
  pdas,
  reportBytes,
  seedOf,
  send,
  signEd25519,
  thresholdSignaturesInstruction,
  ticketMessage,
  tredio,
  TREDIO_PROGRAM_ADDRESS,
  TxError,
} from "@tredio/sdk";

const ROOT = join(import.meta.dir, "..");
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet");
const deployment = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8"));
const heliusFile = join(ROOT, "internal/keys/helius-devnet.txt");
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS).concat(existsSync(heliusFile) ? readFileSync(heliusFile, "utf8").split("\n").filter(Boolean) : []) });
const registry = deployment.accounts.registry as Address;
const USDC = 1_000_000n;
const P = 1_000_000n;

const step = (name: string, tx: string) => console.log(`${name.padEnd(34)} https://explorer.solana.com/tx/${tx}?cluster=devnet`);
const now = () => BigInt(Math.floor(Date.now() / 1000));

const admin = await loadKeypair(join(KEYS, "deployer.json"));
const sponsor = await loadKeypair(join(KEYS, "sponsor.json"));
const ticketSeed = seedOf(join(KEYS, "ticket-signer.json"));
const signerSeeds = [1, 2, 3, 4, 5].map((i) => seedOf(join(KEYS, `oracle-signer-${i}.json`)));
const mint = deployment.accounts.usdcMint as Address;

async function run(name: string, payer: KeyPairSigner, ixs: Parameters<typeof send>[2], computeUnits = 400_000) {
  try {
    const sent = await send(rpc, payer, ixs, { computeUnits });
    step(name, sent.signature);
    return sent;
  } catch (e) {
    if (e instanceof TxError) console.error(e.logs.join("\n"));
    throw e;
  }
}

/** A wallet's sponsored account: the backend's ticket, the sponsor pays, the wallet signs only. */
async function sponsoredAccount(wallet: KeyPairSigner) {
  const expires = now() + 600n;
  const msg = ticketMessage(TREDIO_PROGRAM_ADDRESS, addrBytes(wallet.address), expires);
  const ticket = inlineSignatureInstruction(signEd25519(ticketSeed, msg), msg);
  const open = await tredio.getOpenWalletAccountInstructionAsync({ wallet, payer: sponsor, ticketExpires: expires });
  await run("open sponsored account", sponsor, [ticket, open]);
  return pdas.walletAccount(wallet.address);
}

function addrBytes(a: Address): Uint8Array {
  return Uint8Array.from(getAddressEncoder().encode(a));
}

async function fundedWallet(name: string, usdc: bigint) {
  const wallet = await generateKeyPairSigner();
  const acct = await sponsoredAccount(wallet);
  await run(`${name}: faucet`, sponsor, [await faucet.getDripInstructionAsync({ wallet, payer: sponsor, amount: usdc })]);
  const [source] = await findAssociatedTokenPda({ owner: wallet.address, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  await run(`${name}: deposit`, sponsor, [await tredio.getDepositInstructionAsync({ account: acct, source, depositor: wallet, amount: usdc })]);
  return { wallet, acct };
}

async function signed(bytes: Uint8Array, build: () => Promise<Parameters<typeof send>[2][number]>, name: string) {
  const sigs = signerSeeds.slice(0, 3).map((s) => signEd25519(s, bytes));
  // Instruction 0 and 1 are the compute budget; the signatures are 2; the signed instruction is 3.
  await run(name, admin, [thresholdSignaturesInstruction(sigs, 3, bytes.length), await build()]);
}

let run_id = BigInt(Date.now());
async function report(slot: number, number: number, index: bigint, name: string) {
  run_id += 1n;
  const bytes = reportBytes(registry, run_id, now() - 2n, [{ slot, number, index }]);
  await signed(bytes, () => tredio.getSubmitReportInstructionAsync({ registry, report: bytes }), name);
}

// 1. A person's wallet, a session, test USDC.
const trader = await fundedWallet("trader", 200n * USDC);
const session = await generateKeyPairSigner();
const grant = { __kind: "GrantSession" as const, fields: [{ session: session.address, expires: now() + 7n * 86_400n, allowed: 0xff, dailyCap: 150n * USDC }] as const };
await run("wallet grants a session", sponsor, [await tredio.getOwnerCallInstructionAsync({ account: trader.acct, signer: trader.wallet, action: grant })]);

// 2. The house account (labelled on chain) provides liquidity and pool cash.
const house = await fundedWallet("house", 1_000n * USDC);
await run("label the house account", admin, [await tredio.getSetLabelInstructionAsync({ account: house.acct, authority: admin, label: 1 })]);
await run("house funds the perps pool", sponsor, [await tredio.getDepositPoolInstructionAsync({ account: house.acct, owner: house.wallet, amount: 500n * USDC })]);

// 3. The oracle lists a trend into a free slot and reports.
const reg = await rpc.getAccountInfo(registry, { encoding: "base64", dataSlice: { offset: 8 + 32 * 8 + 8, length: 4 } }).send();
const number = Buffer.from(reg.value!.data[0], "base64").readUInt32LE(0);
const slot = (number - 1) % 64;
const identifier = `e2e-${Date.now().toString(36)}`;
const listing = listingBytes(registry, { slot, number, observedAt: now() - 2n, index: 40n * P, assetClass: 6, smartMoneyConfirmed: false, surfacer: trader.acct, reviewRequestHash: new Uint8Array(32).fill(1), reviewResponseHash: new Uint8Array(32).fill(2), asset: "", identifier });
await signed(listing, () => tredio.getListTrendInstructionAsync({ registry, payer: admin, listing, number }), `list trend ${identifier}`);

// 4. The keeper opens a 15-minute series and its market.
const cfg = await tredio.fetchConfig(rpc, deployment.accounts.config);
const id = cfg.data.nextSeries;
const series = await pdas.series(id);
await run("open a 15-minute series", admin, [await tredio.getOpenSeriesInstructionAsync({ registry, series, upMint: await pdas.upMint(id), downMint: await pdas.downMint(id), payer: admin, slot, trendNumber: number, window: 900n })]);
const market = await generateKeyPairSigner();
const lamports = await rpc.getMinimumBalanceForRentExemption(MARKET_SPACE).send();
await run("create its market", admin, [getCreateAccountInstruction({ payer: admin, newAccount: market, lamports, space: MARKET_SPACE, programAddress: TREDIO_PROGRAM_ADDRESS }), tredio.getInitMarketInstruction({ series, market: market.address, payer: admin })]);

// 5. The house mints sets and rests an Up ask at 0.45; the session buys 5 Up inside its anchored band
//    (a 15-minute series at the money is worth about 0.39, so a session may pay up to about 0.49).
const housePos = await pdas.position(house.acct, id);
await run("house mints 50 sets", sponsor, [await tredio.getMintSetsInstructionAsync({ registry, series, account: house.acct, position: housePos, signer: house.wallet, payer: sponsor, amount: 50n * USDC })], 200_000);
await run("house rests an Up ask at 0.45", sponsor, [await tredio.getPlaceInstructionAsync({ registry, series, market: market.address, account: house.acct, position: housePos, signer: house.wallet, payer: sponsor, side: 0, dir: 1, tick: 450, size: 20n * USDC, tif: 0, maxFills: 40 })], 200_000);
const traderPos = await pdas.position(trader.acct, id);
await run("session mints 10 sets", sponsor, [await tredio.getMintSetsInstructionAsync({ registry, series, account: trader.acct, position: traderPos, signer: session, payer: sponsor, amount: 10n * USDC })], 200_000);
await run("session buys 5 Up (IOC)", sponsor, [await tredio.getPlaceInstructionAsync({ registry, series, market: market.address, account: trader.acct, position: traderPos, signer: session, payer: sponsor, side: 0, dir: 0, tick: 600, size: 5n * USDC, tif: 2, maxFills: 40 })], 300_000);
const pos = await tredio.fetchPosition(rpc, traderPos);
console.log(`trader position: ${Number(pos.data.up) / 1e6} Up, ${Number(pos.data.down) / 1e6} Down`);

// 6. Perps: request at the current run, fill at the next report, close the same way.
const acct = await tredio.fetchTradingAccount(rpc, trader.acct);
const seq = acct.data.perpSeq;
const perpPos = await pdas.perpPosition(trader.acct, seq);
await run("session requests a 3x long", sponsor, [await tredio.getRequestOpenInstructionAsync({ registry, account: trader.acct, position: perpPos, signer: session, payer: sponsor, trendNumber: number, slot, isLong: true, margin: 20n * USDC, leverageBps: 30_000, acceptableIndex: 60n * P })]);
await report(slot, number, 41n * P, "next report: 41 points");
const trend = await pdas.trend(number);
const earner = await pdas.earner(trader.acct);
const perpMarket = await pdas.perpMarket(number);
const execute = async (name: string) => run(name, sponsor, [await tredio.getExecutePerpInstructionAsync({ registry, market: perpMarket, trend, earner, account: trader.acct, position: perpPos, rentPayer: sponsor.address, payer: sponsor })], 300_000);
await execute("keeper fills the open");
const opened = await tredio.fetchPerpPosition(rpc, perpPos);
console.log(`opened at ${Number(opened.data.entryIndex) / 1e6} points, margin ${Number(opened.data.margin) / 1e6} USDC`);
await run("session requests the close", sponsor, [await tredio.getRequestCloseInstructionAsync({ registry, account: trader.acct, position: perpPos, signer: session, acceptableIndex: 0n })]);
await report(slot, number, 43n * P, "next report: 43 points");
await execute("keeper fills the close");
const after = await tredio.fetchTradingAccount(rpc, trader.acct);
console.log(`trader USDC in account: ${Number(after.data.usdc) / 1e6}`);
console.log("e2e ok");
