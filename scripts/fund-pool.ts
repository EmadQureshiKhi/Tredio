/**
 * Adds test USDC to the perps pool on devnet, so the live trends sharing it (each side's open interest
 * across every trend stays within twice its cash) each keep room to trade. The faucet's admin mints test
 * USDC to the house funder's wallet, which opens its trading account if needed, deposits it and moves it
 * into the pool. Devnet only: the test USDC has no value.
 *
 *   bun scripts/fund-pool.ts                  print the pool's cash
 *   bun scripts/fund-pool.ts 50000 --send     add 50,000 test USDC
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { createRpc, faucet, keysFrom, liveTrendCount, loadKeypair, oiCap, pdas, send, tredio, walletUsdcAccount } from "@tredio/sdk";
import { readFileSync } from "node:fs";

const D = JSON.parse(readFileSync(join(import.meta.dir, "../deployments/devnet.json"), "utf8"));
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const usdc = (u: bigint) => (Number(u) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });
const pool = async () => (await tredio.fetchPool(rpc, D.accounts.pool as Address)).data;
const live = liveTrendCount((await tredio.fetchRegistry(rpc, D.accounts.registry as Address)).data.slots);
const before = await pool();
console.log(`pool cash ${usdc(before.cash)} USDC; ${live} live trends; one side of one trend at 100 points may hold ${usdc(oiCap(before.cash, before.maxOiPerSide, 100_000_000n, live))} USDC`);
const amount = BigInt(Math.round(Number(process.argv[2] ?? 0) * 1e6));
if (amount <= 0n || !process.argv.includes("--send")) process.exit(0);

const admin = await loadKeypair(process.env.ADMIN_KEYPAIR ?? join(homedir(), ".config/tredio-solana/devnet/deployer.json"));
const account = await pdas.walletAccount(admin.address);
const ata = await walletUsdcAccount(admin.address, D.accounts.usdcMint as Address);
const ixs = [];
if (!(await tredio.fetchMaybeTradingAccount(rpc, account)).exists) ixs.push(await tredio.getOpenWalletAccountInstructionAsync({ wallet: admin, payer: admin, ticketExpires: 0n }));
// A one-unit drip opens the wallet's token account if it has none; the admin mint adds the rest.
ixs.push(await faucet.getDripInstructionAsync({ wallet: admin, payer: admin, amount: 1n }));
ixs.push(await faucet.getAdminMintInstructionAsync({ admin, destination: ata, amount: amount - 1n }));
ixs.push(await tredio.getDepositInstructionAsync({ account, depositor: admin, source: ata, amount }));
ixs.push(await tredio.getDepositPoolInstructionAsync({ account, owner: admin, amount }));
const sent = await send(rpc, admin, ixs);
const after = await pool();
console.log(`added ${usdc(amount)} USDC (${sent.signature}); pool cash ${usdc(after.cash)}; one side of one trend at 100 points may hold ${usdc(oiCap(after.cash, after.maxOiPerSide, 100_000_000n, live))} USDC`);
