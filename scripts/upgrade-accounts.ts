/**
 * Rewrites every trading account of the first layout (209 bytes, devnet's first trials) in the current
 * layout with the program's `upgrade_account`, keeping each one's owner, balance, nonce and session, so
 * what it holds can be used and withdrawn again. Anyone may do it; the payer covers the extra rent.
 *
 *   bun scripts/upgrade-accounts.ts            list them
 *   bun scripts/upgrade-accounts.ts --send     upgrade them (payer: PAYER_KEYPAIR, default the deployer)
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, getBase58Decoder } from "@solana/kit";
import { createRpc, keysFrom, loadKeypair, send, tredio, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";

const FIRST_LAYOUT = 209n;
const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
const found = await rpc
  .getProgramAccounts(TREDIO_PROGRAM_ADDRESS, {
    encoding: "base64",
    dataSlice: { offset: 115, length: 8 },
    filters: [{ dataSize: FIRST_LAYOUT }, { memcmp: { offset: 0n, bytes: getBase58Decoder().decode(tredio.TRADING_ACCOUNT_DISCRIMINATOR as Uint8Array) as never, encoding: "base58" } }],
  })
  .send();
const usdc = (u: bigint) => (Number(u) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });
for (const a of found) console.log(`${a.pubkey}  ${usdc(Buffer.from(a.account.data[0], "base64").readBigUInt64LE(0))} USDC`);
console.log(`${found.length} trading accounts of the first layout`);
if (!process.argv.includes("--send") || found.length === 0) process.exit(0);
const payer = await loadKeypair(process.env.PAYER_KEYPAIR ?? join(homedir(), ".config/tredio-solana/devnet/deployer.json"));
for (const a of found) {
  const sent = await send(rpc, payer, [tredio.getUpgradeAccountInstruction({ account: a.pubkey as Address, payer })]);
  const after = await tredio.fetchTradingAccount(rpc, a.pubkey as Address);
  console.log(`upgraded ${a.pubkey}: ${usdc(after.data.usdc)} USDC, owner ${after.data.kind === 0 ? after.data.wallet : "a passkey"} (${sent.signature})`);
}
