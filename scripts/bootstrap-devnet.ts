// Sets up the deployed programs on devnet once: the faucet's test USDC, the config (sponsor, ticket
// signer, passkey domain, fees), the registry with its oracle signer set, and the perps pool. Every
// step is skipped when its account already exists, so the script can run again safely. Writes the
// addresses to deployments/devnet.json.
//
// Keys live outside the repository in TREDIO_KEYS (default ~/.config/tredio-solana/devnet).
//   bun scripts/bootstrap-devnet.ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { getCreateAccountInstruction, getTransferSolInstruction } from "@solana-program/system";
import { sha256 } from "@noble/hashes/sha2.js";
import { createRpc, faucet, keysFrom, loadKeypair, loadOrCreateKeypair, pdas, REGISTRY_SPACE, send, tredio, TREDIO_FAUCET_PROGRAM_ADDRESS, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";

const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet");
const ROOT = join(import.meta.dir, "..");
const heliusFile = join(ROOT, "internal/keys/helius-devnet.txt");
const heliusKeys = keysFrom(process.env.HELIUS_API_KEYS) .concat(existsSync(heliusFile) ? readFileSync(heliusFile, "utf8").split("\n").filter(Boolean) : []);
const rpc = createRpc({ cluster: "devnet", heliusKeys });
const log = (msg: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ msg, ...fields }));

const exists = async (a: Address) => (await rpc.getAccountInfo(a, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }).send()).value !== null;

/** The relying-party id passkeys sign for: the app's domain. */
const RP_ID = process.env.PASSKEY_RP_ID ?? "tredio.bid";
const SIGNERS = 5;
const THRESHOLD = 3;

const admin = await loadKeypair(join(KEYS, "deployer.json"));
const sponsor = await loadOrCreateKeypair(join(KEYS, "sponsor.json"));
const ticketSigner = await loadOrCreateKeypair(join(KEYS, "ticket-signer.json"));
const oracleSigners = await Promise.all(Array.from({ length: SIGNERS }, (_, i) => loadOrCreateKeypair(join(KEYS, `oracle-signer-${i + 1}.json`))));
const registryKey = await loadOrCreateKeypair(join(KEYS, "registry.json"));
log("keys", { admin: admin.address, sponsor: sponsor.address, ticketSigner: ticketSigner.address, signers: oracleSigners.map((s) => s.address), registry: registryKey.address });

const faucetPda = await pdas.faucet();
const mint = await pdas.faucetMint();
if (!(await exists(faucetPda))) {
  const sent = await send(rpc, admin, [await faucet.getInitializeInstructionAsync({ admin, programData: await pdas.programData(TREDIO_FAUCET_PROGRAM_ADDRESS) })]);
  log("faucet initialized", { tx: sent.signature, mint });
}

const config = await pdas.config();
if (!(await exists(config))) {
  const ix = await tredio.getInitializeInstructionAsync({
    usdcMint: mint,
    admin,
    programData: await pdas.programData(TREDIO_PROGRAM_ADDRESS),
    args: { treasury: admin.address, sponsor: sponsor.address, ticketSigner: ticketSigner.address, rpIdHash: sha256(new TextEncoder().encode(RP_ID)), paused: 0, testWindow: 900n, takerFeeBps: 20 },
  });
  const sent = await send(rpc, admin, [ix]);
  log("config initialized", { tx: sent.signature, rpId: RP_ID });
}

if (!(await exists(registryKey.address))) {
  const lamports = await rpc.getMinimumBalanceForRentExemption(REGISTRY_SPACE).send();
  const create = getCreateAccountInstruction({ payer: admin, newAccount: registryKey, lamports, space: REGISTRY_SPACE, programAddress: TREDIO_PROGRAM_ADDRESS });
  const init = await tredio.getInitRegistryInstructionAsync({
    registry: registryKey.address,
    admin,
    params: { stalenessLimit: 900n, maxMoveBps: 5_000n, attentionFloor: 5_000_000n, coolingWindow: 3_600n, retireWindow: 7_200n, staleRetireWindow: 21_600n, settlementTolerance: 900n, maxReportAge: 600n, maxFutureSkew: 60n },
    signers: oracleSigners.map((s) => s.address),
    threshold: THRESHOLD,
  });
  const sent = await send(rpc, admin, [create, init], { computeUnits: 200_000 });
  log("registry initialized", { tx: sent.signature, rentSol: Number(lamports) / 1e9 });
}

const pool = await pdas.pool();
if (!(await exists(pool))) {
  const sent = await send(rpc, admin, [await tredio.getInitPoolInstructionAsync({ admin, maxOiPerSide: 250_000_000_000n })]);
  log("pool initialized", { tx: sent.signature });
}

const sponsorBalance = (await rpc.getBalance(sponsor.address).send()).value;
if (sponsorBalance < 300_000_000n) {
  const sent = await send(rpc, admin, [getTransferSolInstruction({ source: admin, destination: sponsor.address, amount: 500_000_000n })]);
  log("sponsor funded", { tx: sent.signature, sol: 0.5 });
}

const deployment = {
  network: "devnet",
  cluster: "devnet",
  explorer: "https://explorer.solana.com/?cluster=devnet",
  programs: { tredio: TREDIO_PROGRAM_ADDRESS, faucet: TREDIO_FAUCET_PROGRAM_ADDRESS },
  accounts: { config, vault: await pdas.vault(), registry: registryKey.address, pool, usdcMint: mint },
  roles: { admin: admin.address, upgradeAuthority: admin.address, sponsor: sponsor.address, ticketSigner: ticketSigner.address, treasury: admin.address },
  oracle: { signers: oracleSigners.map((s) => s.address), threshold: THRESHOLD },
  params: {
    registry: { stalenessLimit: 900, maxMoveBps: 5_000, attentionFloor: 5_000_000, coolingWindow: 3_600, retireWindow: 7_200, staleRetireWindow: 21_600, settlementTolerance: 900, maxReportAge: 600, maxFutureSkew: 60 },
    seriesTestWindow: 900,
    bookTakerFeeBps: 20,
    maxOpenInterestPerSide: 250_000_000_000,
    passkeyRpId: RP_ID,
    faucetDailyLimit: 1_000_000_000,
  },
};
writeFileSync(join(ROOT, "deployments/devnet.json"), `${JSON.stringify(deployment, null, 2)}\n`);
log("wrote deployments/devnet.json");
