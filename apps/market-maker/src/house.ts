// The house account: opened by the house wallet, labelled as house on chain by the admin, and kept
// funded with test USDC on devnet by the faucet admin.
import type { Address, Instruction, KeyPairSigner, Rpc, SolanaRpcApi } from "@solana/kit";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstructionAsync, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { faucet, pdas, send, tredio } from "@tredio/sdk";

export const LABEL_HOUSE = 1;

type Log = (fields: Record<string, unknown>, msg: string) => void;

/** Opens the house account if needed and makes sure it carries the house label. Returns its address. */
export async function ensureHouse(rpc: Rpc<SolanaRpcApi>, wallet: KeyPairSigner, admin: KeyPairSigner | null, log: Log): Promise<{ account: Address; signatures: string[] }> {
  const account = await pdas.walletAccount(wallet.address);
  const signatures: string[] = [];
  const existing = await tredio.fetchMaybeTradingAccount(rpc, account);
  const label = async () => tredio.getSetLabelInstructionAsync({ account, authority: admin!, label: LABEL_HOUSE });
  if (!existing.exists) {
    // Opened and labelled in one transaction, so the account never exists unlabelled.
    const ixs: Instruction[] = [await tredio.getOpenWalletAccountInstructionAsync({ wallet, payer: wallet, ticketExpires: 0n })];
    if (admin) ixs.push(await label());
    const sent = await send(rpc, wallet, ixs, { computeUnits: 120_000 });
    signatures.push(sent.signature);
    log({ account, signature: sent.signature, labelled: admin !== null }, "opened the house account");
  } else if (existing.data.label !== LABEL_HOUSE) {
    if (!admin) throw new Error("the house account is not labelled as house and no admin keypair is configured");
    const sent = await send(rpc, wallet, [await label()], { computeUnits: 60_000 });
    signatures.push(sent.signature);
    log({ account, signature: sent.signature }, "labelled the house account");
  }
  return { account, signatures };
}

/**
 * Tops the house account up to `target` USDC when it holds less than half of it: the faucet admin
 * mints test USDC to the house wallet's token account (created if missing) and the wallet deposits
 * it, in one transaction the house wallet pays for. Devnet only.
 */
export async function ensureFunding(rpc: Rpc<SolanaRpcApi>, wallet: KeyPairSigner, faucetAdmin: KeyPairSigner, account: Address, usdcMint: Address, target: bigint, log: Log): Promise<string | null> {
  const a = await tredio.fetchTradingAccount(rpc, account);
  if (a.data.usdc * 2n >= target) return null;
  const [ata] = await findAssociatedTokenPda({ owner: wallet.address, mint: usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  const held = await rpc
    .getTokenAccountBalance(ata)
    .send()
    .then((r) => BigInt(r.value.amount))
    .catch(() => 0n);
  const mint = target - a.data.usdc - held > 0n ? target - a.data.usdc - held : 0n;
  const ixs: Instruction[] = [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: wallet, owner: wallet.address, mint: usdcMint })];
  if (mint > 0n) ixs.push(await faucet.getAdminMintInstructionAsync({ destination: ata, admin: faucetAdmin, amount: mint }));
  ixs.push(await tredio.getDepositInstructionAsync({ account, source: ata, depositor: wallet, amount: held + mint }));
  const sent = await send(rpc, wallet, ixs, { computeUnits: 150_000 });
  log({ minted: Number(mint) / 1e6, deposited: Number(held + mint) / 1e6, signature: sent.signature }, "funded the house account");
  return sent.signature;
}
