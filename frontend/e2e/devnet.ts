import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { Page } from "@playwright/test";
import {
  AccountRole,
  type Address,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  getAddressDecoder,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { pdas, tredio } from "@tredio/sdk/browser";
import { rpc } from "../src/lib/solana/rpc";
import { solvedTicket } from "../src/lib/account/puzzle";
import { ticketInstruction } from "../src/lib/account/owner";
import { execute } from "../src/lib/solana/tx";
import { dripAndDeposit, mintSets, placeOrder, requestClose } from "../src/lib/trade/builders";
import { readAccount, readBook, readPerps, readTrendSeries, type SeriesView } from "../src/lib/trade/reads";

/**
 * Helpers for the live devnet specs: test keys kept between runs, a Wallet Standard wallet the page
 * sees as an installed wallet (it signs in Node with a test key), and a second account that rests
 * orders on a book so the app has something to trade against.
 */

const STATE = join(__dirname, ".state");

/** A test key's 32-byte seed, made once and kept in e2e/.state (gitignored). */
export function seed(name: string): Uint8Array {
  mkdirSync(STATE, { recursive: true });
  const file = join(STATE, `${name}.seed`);
  if (!existsSync(file)) writeFileSync(file, Buffer.from(ed25519.utils.randomSecretKey()).toString("hex"), { mode: 0o600 });
  return Uint8Array.from(Buffer.from(readFileSync(file, "utf8").trim(), "hex"));
}

export const addressOf = (s: Uint8Array) => getAddressDecoder().decode(ed25519.getPublicKey(s));

/**
 * Notes an account a test opened without a seed of its own (a passkey's), so the run's teardown can
 * label it a demo account (scripts/label-demo.ts reads the same file).
 */
export function recordAccount(address: string): void {
  mkdirSync(STATE, { recursive: true });
  appendFileSync(join(STATE, "created-accounts.txt"), `${address}\n`, { mode: 0o600 });
}
export const signerOf = (s: Uint8Array): Promise<KeyPairSigner> => createKeyPairSignerFromPrivateKeyBytes(s);

/** The ComputeBudget program, and the Memo program a "guard" change adds. */
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

/** How a test wallet changes a message before signing it, as real wallets do. */
export type WalletChange = "fee" | "guard";

/**
 * `fee`: sets its own priority fee (rewrites the `SetComputeUnitPrice` instruction to 100,000
 * micro-lamports a unit, as Solflare does). `guard`: appends an instruction of another program (a
 * memo), as a wallet that adds its own guard instruction does; the program joins the message's
 * accounts, so indices into address lookup tables shift by one.
 */
function changeMessage(message: Uint8Array, change: WalletChange): Uint8Array {
  const m = getCompiledTransactionMessageDecoder().decode(message);
  // Tredio sends version 0 messages (v1 messages carry their instructions differently).
  if (m.version !== 0 && m.version !== "legacy") return message;
  if (change === "fee") {
    const budget = m.staticAccounts.indexOf(COMPUTE_BUDGET as Address);
    const data = new Uint8Array(9);
    data[0] = 3;
    new DataView(data.buffer).setBigUint64(1, 100_000n, true);
    const instructions = m.instructions.map((ix) => (ix.programAddressIndex === budget && ix.data?.[0] === 3 ? { ...ix, data } : ix));
    return new Uint8Array(getCompiledTransactionMessageEncoder().encode({ ...m, instructions } as never));
  }
  const n = m.staticAccounts.length;
  const shift = (i: number) => (i >= n ? i + 1 : i);
  const instructions = [
    ...m.instructions.map((ix) => ({ ...ix, programAddressIndex: shift(ix.programAddressIndex), accountIndices: ix.accountIndices?.map(shift) })),
    { programAddressIndex: n, data: new TextEncoder().encode("guard") },
  ];
  const header = { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 };
  return new Uint8Array(getCompiledTransactionMessageEncoder().encode({ ...m, header, staticAccounts: [...m.staticAccounts, MEMO as Address], instructions } as never));
}

/**
 * Registers a Wallet Standard wallet on the page (both registration paths), with
 * `solana:signTransaction` and `solana:signMessage` signed in Node by `walletSeed`. "E2E Wallet"
 * signs only as its own address and never changes the transaction; with `changes`, the wallet
 * ("E2E Fee Setter" or "E2E Guard") changes every message before signing it (see `changeMessage`),
 * and returns the other signatures as they were (now over another message), as a real wallet does.
 */
export async function installTestWallet(page: Page, walletSeed: Uint8Array, opts: { changes?: WalletChange } = {}): Promise<string> {
  const address = addressOf(walletSeed);
  const publicKey = Array.from(ed25519.getPublicKey(walletSeed));
  const name = opts.changes === "fee" ? "E2E Fee Setter" : opts.changes === "guard" ? "E2E Guard" : "E2E Wallet";
  await page.exposeFunction("__e2eSignTransaction", (wire: number[]) => {
    const bytes = Uint8Array.from(wire);
    // Wire: compact-u16 signature count (one byte below 128), the signatures, then the message.
    const count = bytes[0]!;
    const before = bytes.slice(1 + 64 * count);
    const message = opts.changes ? changeMessage(before, opts.changes) : before;
    const keys = getCompiledTransactionMessageDecoder().decode(message).staticAccounts;
    const at = keys.indexOf(address as Address);
    if (at < 0 || at >= count) throw new Error("not a signer of this transaction");
    const out = new Uint8Array(1 + 64 * count + message.length);
    out.set(bytes.slice(0, 1 + 64 * count));
    out.set(ed25519.sign(message, walletSeed), 1 + 64 * at);
    out.set(message, 1 + 64 * count);
    return Array.from(out);
  });
  await page.exposeFunction("__e2eSignMessage", (message: number[]) => Array.from(ed25519.sign(Uint8Array.from(message), walletSeed)));
  await page.addInitScript(
    ({ address, publicKey, name }) => {
      const chains = ["solana:devnet"] as const;
      const account = { address, publicKey: new Uint8Array(publicKey), chains, features: ["solana:signTransaction", "solana:signMessage"] };
      const icon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI+PHJlY3Qgd2lkdGg9IjMyIiBoZWlnaHQ9IjMyIiByeD0iOCIgZmlsbD0iIzRhNWNmZiIvPjwvc3ZnPg==";
      const w = window as unknown as { __e2eSignTransaction: (b: number[]) => Promise<number[]>; __e2eSignMessage: (b: number[]) => Promise<number[]> };
      const wallet = {
        version: "1.0.0",
        name,
        icon,
        chains,
        accounts: [] as (typeof account)[],
        features: {
          "standard:connect": {
            version: "1.0.0",
            connect: async () => {
              wallet.accounts = [account];
              return { accounts: wallet.accounts };
            },
          },
          "standard:disconnect": {
            version: "1.0.0",
            disconnect: async () => {
              wallet.accounts = [];
            },
          },
          "standard:events": { version: "1.0.0", on: () => () => undefined },
          "solana:signTransaction": {
            version: "1.0.0",
            supportedTransactionVersions: ["legacy", 0],
            signTransaction: async (...inputs: Array<{ transaction: Uint8Array }>) => Promise.all(inputs.map(async (i) => ({ signedTransaction: new Uint8Array(await w.__e2eSignTransaction(Array.from(i.transaction))) }))),
          },
          "solana:signMessage": {
            version: "1.0.0",
            signMessage: async (...inputs: Array<{ message: Uint8Array }>) => Promise.all(inputs.map(async (i) => ({ signedMessage: i.message, signature: new Uint8Array(await w.__e2eSignMessage(Array.from(i.message))) }))),
          },
        },
      };
      const register = (api: { register: (w: unknown) => unknown }) => api.register(wallet);
      window.addEventListener("wallet-standard:app-ready", (e) => register((e as CustomEvent).detail));
      window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
    },
    { address, publicKey, name },
  );
  return address;
}

/**
 * Tops `address` up to at least `minSol` devnet SOL from the keypair file at E2E_FUNDER_KEYPAIR
 * (never committed or printed). Returns false when no funder is set.
 */
export async function ensureSol(address: string, minSol: number): Promise<boolean> {
  const have = Number((await rpc.getBalance(address as Address, { commitment: "confirmed" }).send()).value) / 1e9;
  if (have >= minSol) return true;
  const file = process.env.E2E_FUNDER_KEYPAIR;
  if (!file) return false;
  const funder = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(file, "utf8")) as number[]));
  await execute({ computeUnits: 10_000, selfPay: true, selfPayer: funder, build: async () => [transferSol(funder, address as Address, BigInt(Math.ceil((minSol - have + 0.01) * 1e9)))] });
  return true;
}

/** A System program transfer (instruction 2: u32 tag, u64 lamports). */
function transferSol(from: KeyPairSigner, to: Address, amount: bigint): Instruction {
  const data = new Uint8Array(12);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, amount, true);
  return {
    programAddress: "11111111111111111111111111111111" as Address,
    accounts: [{ address: from.address, role: AccountRole.WRITABLE_SIGNER, signer: from } as never, { address: to, role: AccountRole.WRITABLE }],
    data,
  };
}

/** The fee payer of a confirmed transaction. */
export async function feePayerOf(signature: string): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const t = await rpc.getTransaction(signature as never, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send();
    if (t) return (t.transaction.message.accountKeys as unknown as string[])[0]!;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`transaction ${signature} not found`);
}

/** The maker's trading account, opened (with the API's ticket) and holding at least `usdc` USDC. */
async function makerAccount(makerSeed: Uint8Array, usdc: bigint): Promise<{ wallet: KeyPairSigner; acct: Address }> {
  const wallet = await signerOf(makerSeed);
  const acct = await pdas.walletAccount(wallet.address);
  if (!(await readAccount(acct))) {
    const ticket = await solvedTicket({ wallet: wallet.address });
    if (!ticket) throw new Error("the API issues no activation tickets");
    const ownerSeed = Uint8Array.from(getAddressEncoder().encode(wallet.address));
    await execute({ computeUnits: 120_000, build: async (payer) => [ticketInstruction(ticket, ownerSeed), await tredio.getOpenWalletAccountInstructionAsync({ wallet, payer, ticketExpires: BigInt(ticket.expiresAt) })] });
  }
  const a = await readAccount(acct);
  if (!a || a.usdc < usdc) await execute({ computeUnits: 150_000, build: (payer) => dripAndDeposit(acct, wallet, payer, 100_000_000n) });
  return { wallet, acct };
}

/**
 * A second account places an order on `series`' book with its own wallet (a wallet owner's order is
 * not anchored to the session band): a resting post-only order, or an IOC that takes what rests.
 * Selling mints the pairs it sells first. Returns its trading account.
 */
export async function makerOrder(makerSeed: Uint8Array, series: SeriesView, o: { side: "up" | "down"; dir: "buy" | "sell"; tick: number; size: bigint; tif: "postOnly" | "ioc" }): Promise<string> {
  const { wallet, acct } = await makerAccount(makerSeed, o.size);
  if (o.dir === "sell") await execute({ computeUnits: 200_000, build: (payer) => mintSets(series, o.size)({ account: acct, signer: wallet, payer }) });
  await execute({ computeUnits: 300_000, build: (payer) => placeOrder(series, o)({ account: acct, signer: wallet, payer }) });
  return acct;
}

/**
 * Clears what a post-only `dir` order at `tick` would cross, so it rests: the maker takes every
 * opposite order on that side's book at or past `tick` with IOCs (its own are cancelled, not
 * filled). Earlier runs and the demo traders leave orders priced for an index that has moved since.
 */
export async function clearCrossing(makerSeed: Uint8Array, series: SeriesView, o: { side: "up" | "down"; dir: "buy" | "sell"; tick: number }): Promise<void> {
  if (!series.market) return;
  // A sweep stops at the program's fill cap, so read the book again until nothing crosses.
  for (let round = 0; round < 4; round++) {
    const book = (await readBook(series.market)).orders[o.side];
    const crossing = o.dir === "buy" ? book.asks.filter((x) => x.tick <= o.tick) : book.bids.filter((x) => x.tick >= o.tick);
    if (crossing.length === 0) return;
    const size = crossing.reduce((a, x) => a + x.size, 0n);
    await makerOrder(makerSeed, series, { side: o.side, dir: o.dir, tick: o.tick, size, tif: "ioc" });
  }
  throw new Error(`orders still cross ${o.side} ${o.dir} at ${o.tick} after four sweeps`);
}

/**
 * Asks to close every open perp of the account `walletSeed`'s wallet owns, at any index (each fills at the next
 * report); returns how many it asked to close. A run that stops between a spec's open and close leaves a position,
 * and the program holds an account to 32 open at a time. Positions on a retired trend are left to the keeper.
 */
export async function closeOpenPerps(walletSeed: Uint8Array): Promise<number> {
  const wallet = await signerOf(walletSeed);
  const acct = await pdas.walletAccount(wallet.address);
  const a = await readAccount(acct);
  if (!a) return 0;
  let asked = 0;
  for (const p of (await readPerps(acct, a.perpSeq)).filter((x) => x.state === "open")) {
    // Closing a long sells (any index down to 0 will do); closing a short buys (up to the index's top, 100 points).
    const acceptable = p.isLong ? 0n : 100_000_000n;
    const sent = await execute({ computeUnits: 80_000, build: (payer) => requestClose(p.address, acceptable)({ account: acct, signer: wallet, payer }) }).then(
      () => true,
      () => false,
    );
    if (sent) asked++;
  }
  return asked;
}

/** A second account rests an Up ask on `series`' book (it mints the pairs first). */
export const restAsk = (makerSeed: Uint8Array, series: SeriesView, tick: number, size: bigint) => makerOrder(makerSeed, series, { side: "up", dir: "sell", tick, size, tif: "postOnly" });

/** A trend with an open, listed series that has at least `minLeft` seconds to run. */
export async function liveSeries(minLeft = 240): Promise<{ identifier: string; number: number; series: SeriesView } | null> {
  const list = (await (await fetch(`${process.env.E2E_API_URL ?? "http://localhost:4000"}/v1/trends`)).json()) as { trends: Array<{ identifier: string; number: number; status: string; updatedAt: number }> };
  const now = Math.floor(Date.now() / 1000);
  for (const t of list.trends.filter((x) => x.status === "active")) {
    const s = (await readTrendSeries(t.number)).find((x) => x.outcome === "open" && x.market && x.expiry - now >= minLeft);
    if (s) return { identifier: t.identifier, number: t.number, series: s };
  }
  return null;
}
