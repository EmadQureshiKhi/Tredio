/**
 * Sends the program admin's instructions (the signer set, the registry's parameters, the pool's ceiling,
 * resuming paused areas, the operator, the config) the way the admin can sign them on chain:
 * - while the admin is a plain key (the deployer), that key signs them;
 * - once the admin is the Squads multisig's vault, they become a vault transaction one member proposes
 *   and approves, a single approval is shown not to execute it, a second member approves, and it runs.
 * On devnet the team holds the three member keys (`squads-member-N.json` in TREDIO_KEYS), so this runs
 * end to end from one machine; on mainnet each member approves from their own.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AccountMeta, AccountRole, type Address, createNoopSigner, type Instruction, type TransactionSigner } from "@solana/kit";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, type Signer, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { createRpc, keysFrom, loadKeypair, send, tredio } from "@tredio/sdk";

const ROOT = join(import.meta.dir, "../..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const D = JSON.parse(readFileSync(join(ROOT, `deployments/${CLUSTER}.json`), "utf8"));
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana", CLUSTER);

function rpcUrl(): string {
  if (process.env.SOLANA_RPC_URL) return process.env.SOLANA_RPC_URL;
  const key = keysFrom(process.env.HELIUS_API_KEYS)[0];
  return key ? `https://${CLUSTER}.helius-rpc.com/?api-key=${key}` : `https://api.${CLUSTER}.solana.com`;
}

const web3Keypair = (file: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(KEYS, file), "utf8"))));

/** A kit instruction as web3.js has it (the Squads SDK builds vault transactions with web3.js). */
export function toWeb3(ix: Instruction): TransactionInstruction {
  const keys = (ix.accounts ?? []).map((a: AccountMeta) => ({
    pubkey: new PublicKey(a.address),
    isSigner: a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER,
    isWritable: a.role === AccountRole.WRITABLE || a.role === AccountRole.WRITABLE_SIGNER,
  }));
  return new TransactionInstruction({ programId: new PublicKey(ix.programAddress), keys, data: Buffer.from(ix.data ?? new Uint8Array()) });
}

/** Who the config names as the admin now, and whether that is the multisig's vault. */
export async function currentAdmin(): Promise<{ admin: Address; isVault: boolean }> {
  const rpc = createRpc({ cluster: CLUSTER, heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
  const admin = (await tredio.fetchConfig(rpc, D.accounts.config as Address)).data.admin;
  return { admin, isVault: Boolean(D.squads?.vault) && admin === D.squads.vault };
}

/**
 * Builds the admin's instructions with `build(admin)` and sends them as the admin: signed by the
 * deployer while it is the admin, or as an approved Squads proposal once the vault is. Returns the
 * signature that ran them.
 */
export async function asAdmin(memo: string, build: (admin: TransactionSigner) => Promise<Instruction[]>): Promise<string> {
  const { admin, isVault } = await currentAdmin();
  if (!isVault) {
    const key = await loadKeypair(process.env.ADMIN_KEYPAIR ?? join(KEYS, "deployer.json"));
    if (key.address !== admin) throw new Error(`the config's admin is ${admin}, not this key (${key.address}) nor the multisig's vault`);
    const rpc = createRpc({ cluster: CLUSTER, heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
    return (await send(rpc, key, await build(key))).signature;
  }
  return viaMultisig(memo, (await build(createNoopSigner(admin))).map(toWeb3));
}

const connection = () => new Connection(rpcUrl(), "confirmed");

async function sendWeb3(conn: Connection, label: string, ixs: TransactionInstruction[], signers: Signer[], payer: Keypair, opts: { computeUnits?: number; lookupTables?: Awaited<ReturnType<typeof multisig.instructions.vaultTransactionExecute>>["lookupTableAccounts"] } = {}): Promise<string> {
  const budget = [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }), ...(opts.computeUnits ? [ComputeBudgetProgram.setComputeUnitLimit({ units: opts.computeUnits })] : [])];
  for (let attempt = 1; ; attempt++) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [...budget, ...ixs] }).compileToV0Message(opts.lookupTables ?? []));
    tx.sign([payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey))]);
    try {
      const sig = await conn.sendTransaction(tx, { maxRetries: 5 });
      const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      if (res.value.err) throw new Error(`${label} failed on chain: ${JSON.stringify(res.value.err)} (${sig})`);
      console.log(`  ${label}: ${sig}`);
      return sig;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (attempt < 3 && /block height exceeded|Blockhash not found|expired/i.test(msg)) continue;
      throw e;
    }
  }
}

/** Runs `inner` as the vault: member 1 proposes and approves, one approval is shown not to execute, member 2 approves, it executes. */
export async function viaMultisig(memo: string, inner: TransactionInstruction[]): Promise<string> {
  if (CLUSTER !== "devnet") throw new Error("on mainnet each member approves from their own machine (MAINNET.md)");
  const conn = connection();
  const pda = new PublicKey(D.squads.multisig);
  const vault = new PublicKey(D.squads.vault);
  const payer = web3Keypair("deployer.json");
  const [m1, m2] = [web3Keypair("squads-member-1.json"), web3Keypair("squads-member-2.json")];
  const account = await multisig.accounts.Multisig.fromAccountAddress(conn, pda);
  const index = BigInt(account.transactionIndex.toString()) + 1n;
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const common = { multisigPda: pda, transactionIndex: index };
  console.log(`${memo}: through the multisig ${pda.toBase58()} (proposal ${index})`);
  await sendWeb3(
    conn,
    `proposal ${index}: create and approve (member 1)`,
    [
      multisig.instructions.vaultTransactionCreate({ ...common, creator: m1.publicKey, rentPayer: payer.publicKey, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: new TransactionMessage({ payerKey: vault, recentBlockhash: blockhash, instructions: inner }), memo: memo.slice(0, 120) }),
      multisig.instructions.proposalCreate({ ...common, creator: m1.publicKey, rentPayer: payer.publicKey }),
      multisig.instructions.proposalApprove({ ...common, member: m1.publicKey }),
    ],
    [m1],
    payer,
  );
  // One approval cannot execute.
  const early = await multisig.instructions.vaultTransactionExecute({ connection: conn, ...common, member: m1.publicKey });
  const { blockhash: bh } = await conn.getLatestBlockhash("confirmed");
  const probe = new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: bh, instructions: [early.instruction] }).compileToV0Message(early.lookupTableAccounts));
  probe.sign([payer, m1]);
  const sim = await conn.simulateTransaction(probe, { sigVerify: false });
  if (!sim.value.err) throw new Error("one approval could execute: stop");
  console.log(`  one approval cannot execute: ${JSON.stringify(sim.value.err)}`);
  await sendWeb3(conn, `proposal ${index}: approve (member 2)`, [multisig.instructions.proposalApprove({ ...common, member: m2.publicKey })], [m2], payer);
  const ready = await multisig.instructions.vaultTransactionExecute({ connection: conn, ...common, member: m1.publicKey });
  return sendWeb3(conn, `proposal ${index}: execute`, [ready.instruction], [m1], payer, { computeUnits: 600_000, lookupTables: ready.lookupTableAccounts });
}
