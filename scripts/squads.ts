#!/usr/bin/env bun
/**
 * The Squads v4 multisig that holds the upgrade authority of Tredio's programs.
 *
 *   bun scripts/squads.ts status                         what the multisig is and who may upgrade each program
 *   bun scripts/squads.ts create                         a 2-of-3 multisig (idempotent), recorded in deployments/<cluster>.json
 *   bun scripts/squads.ts hand-over <program>            the program's IDL delegated to the deployer, then its upgrade authority to the vault
 *   bun scripts/squads.ts upgrade <program> <buffer> [--expect <sha256>]
 *                                                        an upgrade from a buffer the deployer wrote: the checks, the
 *                                                        buffer to the vault, one member proposes and approves, a second
 *                                                        approves, the proposal executes; then the deployed bytes are
 *                                                        compared with the buffer's (programs/scripts/deploy.sh runs it)
 *
 * <program> is tredio or tredio_faucet. Members are the keypairs squads-member-1..3.json in TREDIO_KEYS (default
 * ~/.config/tredio-solana/<cluster>); the deployer pays fees and rent and is not a member. On devnet the team holds
 * all three member keys: the structure is the one mainnet uses, the members' independence comes with mainnet
 * (MAINNET.md). The admin role (signer rotation, parameters) stays with the deployer for now.
 *
 * Every step that changes an authority first checks what it is about to hand over to, and an upgrade first shows
 * that the deployer alone cannot upgrade and that one approval cannot execute.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  type Signer,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";

const ROOT = join(import.meta.dir, "..");
const CLUSTER = (process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
if (CLUSTER === "mainnet") {
  console.error("mainnet's multisig is set up by its members (MAINNET.md), not from one machine");
  process.exit(1);
}
const DEPLOYMENT_FILE = join(ROOT, `deployments/${CLUSTER}.json`);
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana", CLUSTER);
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SQUADS = multisig.PROGRAM_ID;
const THRESHOLD = 2;
const MEMBERS = 3;
const PRIORITY_MICRO_LAMPORTS = 1_000;

type Deployment = {
  programs: { tredio: string; faucet: string };
  roles: Record<string, string>;
  squads?: SquadsRecord;
  [k: string]: unknown;
};
type SquadsRecord = { program: string; multisig: string; vault: string; vaultIndex: number; threshold: number; members: string[]; timeLock: number; createdIn: string; upgrades?: Record<string, string> };

const deployment = (): Deployment => JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8"));
function save(d: Deployment) {
  writeFileSync(DEPLOYMENT_FILE, `${JSON.stringify(d, null, 2)}\n`);
}

function rpcUrl(): string {
  if (process.env.SOLANA_RPC_URL) return process.env.SOLANA_RPC_URL;
  const key = (process.env.HELIUS_API_KEYS ?? "").split(",").map((k) => k.trim()).find(Boolean);
  if (key) return `https://${CLUSTER}.helius-rpc.com/?api-key=${key}`;
  return `https://api.${CLUSTER}.solana.com`;
}
const connection = new Connection(rpcUrl(), "confirmed");

function keypair(file: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(KEYS, file), "utf8"))));
}
/** The keypair in `file`, made (mode 600) if it does not exist yet. */
function keypairOrNew(file: string): Keypair {
  const path = join(KEYS, file);
  if (existsSync(path)) return keypair(file);
  const k = Keypair.generate();
  writeFileSync(path, JSON.stringify(Array.from(k.secretKey)), { mode: 0o600 });
  chmodSync(path, 0o600);
  return k;
}
const deployer = () => keypair("deployer.json");
const members = () => Array.from({ length: MEMBERS }, (_, i) => keypairOrNew(`squads-member-${i + 1}.json`));

function programId(name: string): PublicKey {
  const d = deployment();
  if (name === "tredio") return new PublicKey(d.programs.tredio);
  if (name === "tredio_faucet" || name === "faucet") return new PublicKey(d.programs.faucet);
  throw new Error(`unknown program ${name}: tredio or tredio_faucet`);
}
const programDataOf = (program: PublicKey) => PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];

/** The upgrade authority in a program-data account, or null when the program is immutable. */
async function upgradeAuthority(program: PublicKey): Promise<PublicKey | null> {
  const info = await connection.getAccountInfo(programDataOf(program));
  if (!info) throw new Error(`no program data for ${program.toBase58()}`);
  return info.data[12] === 1 ? new PublicKey(info.data.subarray(13, 45)) : null;
}

/** Bytes without trailing zero padding, as solana-verify hashes a program. */
function trimmedSha(b: Uint8Array): string {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return createHash("sha256").update(b.subarray(0, end)).digest("hex");
}

/** Sends `ixs` paid by the deployer, signed by `signers` too, with a priority fee; retried on an expired blockhash. */
async function send(label: string, ixs: TransactionInstruction[], signers: Signer[], opts: { computeUnits?: number; lookupTables?: AddressLookupTableAccount[] } = {}): Promise<string> {
  const payer = deployer();
  const budget = [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICRO_LAMPORTS }), ...(opts.computeUnits ? [ComputeBudgetProgram.setComputeUnitLimit({ units: opts.computeUnits })] : [])];
  for (let attempt = 1; ; attempt++) {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [...budget, ...ixs] }).compileToV0Message(opts.lookupTables ?? []);
    const tx = new VersionedTransaction(message);
    tx.sign([payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey))]);
    try {
      const sig = await connection.sendTransaction(tx, { maxRetries: 5 });
      const res = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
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

/** Simulates `ixs` signed by `signers` (fee payer the deployer) and returns the error, or null if it would succeed. */
async function simulateError(ixs: TransactionInstruction[], signers: Signer[], lookupTables: AddressLookupTableAccount[] = []): Promise<string | null> {
  const payer = deployer();
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs] }).compileToV0Message(lookupTables);
  const tx = new VersionedTransaction(message);
  tx.sign([payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey))]);
  const sim = await connection.simulateTransaction(tx, { sigVerify: false });
  if (!sim.value.err) return null;
  const log = (sim.value.logs ?? []).filter((l) => /Error|failed|authority|Proposal|Invalid/i.test(l)).slice(-2).join(" | ");
  return `${JSON.stringify(sim.value.err)}${log ? ` (${log})` : ""}`;
}

// The upgradeable loader's instructions (solana-loader-v3-interface): 3 Upgrade, 4 SetAuthority, 6 ExtendProgram.
function loaderUpgrade(program: PublicKey, buffer: PublicKey, spill: PublicKey, authority: PublicKey): TransactionInstruction {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(3, 0);
  return new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: programDataOf(program), isSigner: false, isWritable: true },
      { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: spill, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}
/** SetAuthority on a program-data account or a buffer (`account`). */
function loaderSetAuthority(account: PublicKey, current: PublicKey, next: PublicKey): TransactionInstruction {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(4, 0);
  return new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: current, isSigner: true, isWritable: false },
      { pubkey: next, isSigner: false, isWritable: false },
    ],
    data,
  });
}
/**
 * ExtendProgram: grows the program data by `bytes`, paid by `payer`; it needs no authority (more room
 * changes nothing a program does). Devnet refuses the checked form (variant 9, "invalid instruction
 * data" on 2026-12-04) and asks this one for at least 10,240 bytes at a time.
 */
export const MIN_EXTEND_BYTES = 10_240;
function loaderExtend(program: PublicKey, payer: PublicKey, bytes: number): TransactionInstruction {
  const data = Buffer.alloc(8);
  data.writeUInt32LE(6, 0);
  data.writeUInt32LE(bytes, 4);
  return new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: programDataOf(program), isSigner: false, isWritable: true },
      { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: payer, isSigner: true, isWritable: true },
    ],
    data,
  });
}

/** The recorded multisig, checked against the chain: our members, our threshold, no config authority, the vault derived from it. */
async function checkedMultisig(): Promise<{ record: SquadsRecord; pda: PublicKey; vault: PublicKey; account: multisig.accounts.Multisig }> {
  const record = deployment().squads;
  if (!record) throw new Error(`no multisig in deployments/${CLUSTER}.json: run create first`);
  const pda = new PublicKey(record.multisig);
  const [vault] = multisig.getVaultPda({ multisigPda: pda, index: record.vaultIndex });
  if (!vault.equals(new PublicKey(record.vault))) throw new Error(`the recorded vault ${record.vault} is not the multisig's vault ${vault.toBase58()}`);
  const account = await multisig.accounts.Multisig.fromAccountAddress(connection, pda);
  const keys = account.members.map((m) => m.key.toBase58()).sort();
  const mine = members().map((m) => m.publicKey.toBase58()).sort();
  if (JSON.stringify(keys) !== JSON.stringify(mine)) throw new Error(`the multisig's members are not the keys in ${KEYS}`);
  if (account.threshold !== THRESHOLD) throw new Error(`the multisig's threshold is ${account.threshold}, not ${THRESHOLD}`);
  if (!account.configAuthority.equals(PublicKey.default)) throw new Error(`the multisig has a config authority (${account.configAuthority.toBase58()}): changes to it must need the members`);
  return { record, pda, vault, account };
}

async function status() {
  const d = deployment();
  console.log(`Squads (${CLUSTER}, program ${SQUADS.toBase58()})`);
  if (!d.squads) console.log("  no multisig recorded yet");
  else {
    const { pda, vault, account } = await checkedMultisig();
    console.log(`  multisig ${pda.toBase58()}: ${account.threshold} of ${account.members.length}, time lock ${account.timeLock} s, no config authority`);
    console.log(`  vault ${vault.toBase58()}`);
    for (const m of account.members) console.log(`  member ${m.key.toBase58()}`);
    console.log(`  transactions so far: ${account.transactionIndex.toString()}`);
  }
  for (const name of ["tredio", "tredio_faucet"]) {
    const id = programId(name);
    const a = await upgradeAuthority(id);
    const who = !a ? "none (immutable)" : d.squads && a.toBase58() === d.squads.vault ? `the Squads vault ${a.toBase58()}` : a.toBase58() === deployer().publicKey.toBase58() ? `the deployer ${a.toBase58()}` : a.toBase58();
    console.log(`  ${name} ${id.toBase58()}: upgrade authority ${who}`);
  }
}

async function create() {
  const d = deployment();
  if (d.squads) {
    const { pda } = await checkedMultisig();
    console.log(`multisig already created: ${pda.toBase58()}`);
    return status();
  }
  const ms = members();
  const createKey = keypairOrNew("squads-create-key.json");
  const [pda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const [vault] = multisig.getVaultPda({ multisigPda: pda, index: 0 });
  const [programConfigPda] = multisig.getProgramConfigPda({});
  const config = await multisig.accounts.ProgramConfig.fromAccountAddress(connection, programConfigPda);
  console.log(`creating a ${THRESHOLD}-of-${MEMBERS} multisig ${pda.toBase58()} (vault ${vault.toBase58()})`);
  const ix = multisig.instructions.multisigCreateV2({
    treasury: config.treasury,
    creator: deployer().publicKey,
    multisigPda: pda,
    // No config authority: adding or removing a member, or changing the threshold, is itself a proposal the members approve.
    configAuthority: null,
    threshold: THRESHOLD,
    members: ms.map((m) => ({ key: m.publicKey, permissions: multisig.types.Permissions.all() })),
    timeLock: 0,
    createKey: createKey.publicKey,
    // Rent of executed transactions and proposals goes back to the deployer, which paid it.
    rentCollector: deployer().publicKey,
  });
  const sig = await send("create the multisig", [ix], [createKey]);
  d.squads = { program: SQUADS.toBase58(), multisig: pda.toBase58(), vault: vault.toBase58(), vaultIndex: 0, threshold: THRESHOLD, members: ms.map((m) => m.publicKey.toBase58()), timeLock: 0, createdIn: sig };
  save(d);
  await checkedMultisig();
  console.log(`recorded in deployments/${CLUSTER}.json`);
}

/** Runs the program-metadata CLI (the version deploy.sh uses). */
async function programMetadata(args: string[]): Promise<string> {
  const p = Bun.spawn(["npx", "--yes", "@solana-program/program-metadata@0.11.0", ...args, "-k", join(KEYS, "deployer.json"), "--rpc", rpcUrl(), "--priority-fees", String(PRIORITY_MICRO_LAMPORTS)], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`program-metadata ${args[0]} failed: ${(err || out).trim().slice(0, 400)}`);
  return out;
}

async function handOver(name: string) {
  const id = programId(name);
  const { vault } = await checkedMultisig();
  const current = await upgradeAuthority(id);
  if (current?.equals(vault)) {
    console.log(`${name}: the vault already holds the upgrade authority`);
    return;
  }
  const me = deployer();
  if (!current?.equals(me.publicKey)) throw new Error(`${name}: the upgrade authority is ${current?.toBase58() ?? "none"}, not the deployer: nothing to hand over from here`);
  // The canonical IDL can be written by the program's upgrade authority or by an extra authority it names. Name the
  // deployer first, so the IDL can still be published after the vault holds the upgrade authority (an IDL never
  // changes what the program does).
  console.log(`${name}: delegating its on-chain IDL to the deployer`);
  await programMetadata(["set-authority", "idl", id.toBase58(), "--new-authority", me.publicKey.toBase58()]);
  console.log(`${name}: handing the upgrade authority to the vault ${vault.toBase58()}`);
  const d = deployment();
  await send(`${name} upgrade authority to the vault`, [loaderSetAuthority(programDataOf(id), me.publicKey, vault)], []);
  const after = await upgradeAuthority(id);
  if (!after?.equals(vault)) throw new Error(`${name}: the upgrade authority is ${after?.toBase58() ?? "none"} after the hand-over`);
  d.roles.upgradeAuthority = vault.toBase58();
  save(d);
  console.log(`${name}: the vault holds the upgrade authority; deployments/${CLUSTER}.json updated`);
}

async function upgrade(name: string, bufferArg: string, expect: string | undefined) {
  const id = programId(name);
  const buffer = new PublicKey(bufferArg);
  const { pda, vault, account } = await checkedMultisig();
  const me = deployer();
  const [m1, m2] = members();
  if (!(await upgradeAuthority(id))?.equals(vault)) throw new Error(`${name}: the vault does not hold its upgrade authority; hand it over first`);
  const buf = await connection.getAccountInfo(buffer);
  if (!buf || !buf.owner.equals(LOADER) || buf.data.readUInt32LE(0) !== 1) throw new Error(`${bufferArg} is not a loader buffer`);
  const bufferAuthority = buf.data[4] === 1 ? new PublicKey(buf.data.subarray(5, 37)) : null;
  // The deployer writes the buffer; it goes to the vault only once every check below has passed, so a
  // refused release leaves a buffer the deployer can still close (solana program close <buffer>).
  if (!bufferAuthority || (!bufferAuthority.equals(vault) && !bufferAuthority.equals(me.publicKey))) throw new Error(`the buffer's authority is ${bufferAuthority?.toBase58() ?? "none"}: neither the deployer nor the vault`);
  const elf = buf.data.subarray(37);
  const bufferSha = trimmedSha(elf);
  if (expect && expect !== bufferSha) throw new Error(`the buffer holds ${bufferSha}, not the expected build ${expect}`);
  console.log(`${name}: upgrading to ${bufferSha} through the multisig ${pda.toBase58()}`);

  // The program data must hold the new program. Growing it needs no authority, so the deployer pays
  // for it here, at least MIN_EXTEND_BYTES at a time; the upgrade itself still needs the members.
  const data = await connection.getAccountInfo(programDataOf(id));
  const room = data!.data.length - 45;
  const short = elf.length > room ? elf.length - room : 0;
  const inner: TransactionInstruction[] = [loaderUpgrade(id, buffer, me.publicKey, vault)];

  // 1. The deployer alone can no longer upgrade.
  const alone = await simulateError([loaderUpgrade(id, buffer, me.publicKey, me.publicKey)], []);
  if (!alone) throw new Error("the deployer alone could upgrade: stop");
  console.log(`  the deployer alone cannot upgrade: ${alone}`);

  // 2. Room for the new program, the buffer to the vault (the upgrade needs the same authority on
  // both), then member 1 proposes and approves.
  if (short > 0) {
    const bytes = Math.max(short, MIN_EXTEND_BYTES);
    console.log(`  the program data grows by ${bytes} bytes (the new program needs ${short} more)`);
    await send("extend the program data", [loaderExtend(id, me.publicKey, bytes)], []);
  }
  if (!bufferAuthority.equals(vault)) await send("buffer authority to the vault", [loaderSetAuthority(buffer, me.publicKey, vault)], []);
  const index = BigInt(account.transactionIndex.toString()) + 1n;
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const vaultMessage = new TransactionMessage({ payerKey: vault, recentBlockhash: blockhash, instructions: inner });
  const common = { multisigPda: pda, transactionIndex: index };
  await send(
    `proposal ${index}: create and approve (member 1)`,
    [
      multisig.instructions.vaultTransactionCreate({ ...common, creator: m1.publicKey, rentPayer: me.publicKey, vaultIndex: 0, ephemeralSigners: 0, transactionMessage: vaultMessage, memo: `upgrade ${name} to ${bufferSha.slice(0, 16)}` }),
      multisig.instructions.proposalCreate({ ...common, creator: m1.publicKey, rentPayer: me.publicKey }),
      multisig.instructions.proposalApprove({ ...common, member: m1.publicKey }),
    ],
    [m1],
  );

  // 3. One approval does not execute.
  const exec = await multisig.instructions.vaultTransactionExecute({ connection, ...common, member: m1.publicKey });
  const early = await simulateError([exec.instruction], [m1], exec.lookupTableAccounts);
  if (!early) throw new Error("one approval could execute: stop");
  console.log(`  one approval cannot execute: ${early}`);

  // 4. The second member approves, and the proposal executes.
  await send(`proposal ${index}: approve (member 2)`, [multisig.instructions.proposalApprove({ ...common, member: m2.publicKey })], [m2]);
  const ready = await multisig.instructions.vaultTransactionExecute({ connection, ...common, member: m1.publicKey });
  const sig = await send(`proposal ${index}: execute the upgrade`, [ready.instruction], [m1], { computeUnits: 1_400_000, lookupTables: ready.lookupTableAccounts });

  // 5. What runs now is what the buffer held, and the vault still holds the authority.
  const after = await connection.getAccountInfo(programDataOf(id));
  const deployed = trimmedSha(after!.data.subarray(45));
  if (deployed !== bufferSha) throw new Error(`deployed ${deployed}, expected ${bufferSha}`);
  if (!(await upgradeAuthority(id))?.equals(vault)) throw new Error("the upgrade authority moved");
  console.log(`${name}: runs ${deployed}; the vault still holds its upgrade authority`);
  const d = deployment();
  d.squads = { ...d.squads!, upgrades: { ...(d.squads!.upgrades ?? {}), [name]: sig } };
  save(d);
}

const [cmd, ...rest] = process.argv.slice(2);
const flag = (n: string) => {
  const i = rest.indexOf(n);
  return i >= 0 ? rest[i + 1] : undefined;
};
try {
  if (cmd === "status") await status();
  else if (cmd === "create") await create();
  else if (cmd === "hand-over" && rest[0]) await handOver(rest[0]);
  else if (cmd === "upgrade" && rest[0] && rest[1]) await upgrade(rest[0], rest[1], flag("--expect"));
  else {
    console.error("usage: bun scripts/squads.ts status | create | hand-over <program> | upgrade <program> <buffer> [--expect <sha256>]");
    process.exit(1);
  }
} catch (e) {
  console.error(`squads: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
