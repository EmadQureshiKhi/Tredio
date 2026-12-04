import { describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  type Address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { type SolanaWallet, walletOrder, walletSigner } from "../src/lib/account/wallets";
import { onlyBudgetChanged } from "../src/lib/solana/budget-change";
import { mayChangeMessage, SignerChangedMessage } from "../src/lib/solana/tx";

const seed = new Uint8Array(32).fill(7);
const address = getAddressDecoder().decode(ed25519.getPublicKey(seed));
const SPONSOR = "8Y6p2utz4KwTVkNDHwvuTSWmdxgVVi8jEPv42Qv19QvU" as Address;
const BUDGET = "ComputeBudget111111111111111111111111111111" as Address;

const APP = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address;

/** A transaction with `payer` as fee payer: a compute budget and an app instruction the wallet signs. */
function tx(payer: Address, blockhash = "11111111111111111111111111111111") {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash as never, lastValidBlockHeight: 9n }, m),
    (m) =>
      appendTransactionMessageInstructions(
        [
          { programAddress: BUDGET, data: Uint8Array.of(3, 1, 0, 0, 0, 0, 0, 0, 0) },
          { programAddress: APP, accounts: [{ address, role: 2 }], data: Uint8Array.of(1, 2, 3) },
        ],
        m,
      ),
  );
  return compileTransaction(msg);
}

type Change = "none" | "fee" | "append" | "tamper";

/**
 * A Wallet Standard wallet that signs in place, or first changes the message: sets its own priority
 * fee (as Solflare does), appends a compute-budget instruction, or alters the app's instruction.
 */
function fakeWallet(change: Change): SolanaWallet {
  const signTransaction = async (...inputs: Array<{ transaction: Uint8Array }>) =>
    inputs.map((i) => {
      const t = getTransactionDecoder().decode(i.transaction);
      let message = new Uint8Array(t.messageBytes);
      if (change !== "none") {
        const m = getCompiledTransactionMessageDecoder().decode(message);
        if (m.version !== 0) throw new Error("v0 only");
        const budget = m.staticAccounts.indexOf(BUDGET);
        const instructions = m.instructions.map((ix) => {
          if (change === "fee" && ix.programAddressIndex === budget) return { ...ix, data: Uint8Array.of(3, 0x40, 0x42, 0x0f, 0, 0, 0, 0, 0) };
          if (change === "tamper" && ix.programAddressIndex !== budget) return { ...ix, data: Uint8Array.of(9, 9, 9) };
          return ix;
        });
        if (change === "append") instructions.push({ programAddressIndex: budget, data: Uint8Array.of(2, 0x40, 0x0d, 0x03, 0) } as never);
        message = new Uint8Array(getCompiledTransactionMessageEncoder().encode({ ...m, instructions }));
      }
      const signed = { messageBytes: message, signatures: { ...t.signatures, [address]: ed25519.sign(message, seed) } };
      return { signedTransaction: new Uint8Array(getTransactionEncoder().encode(signed as never)) };
    });
  return { name: change === "none" ? "Plain" : "Changer", features: { "solana:signTransaction": { signTransaction } } } as unknown as SolanaWallet;
}

const account = { address, publicKey: ed25519.getPublicKey(seed), chains: [], features: [] } as never;

describe("wallet signer", () => {
  test("a wallet that signs in place adds only its signature to the sponsored transaction", async () => {
    const signer = walletSigner(fakeWallet("none"), account);
    const before = tx(SPONSOR);
    const [after] = await signer.modifyAndSignTransactions([before as never]);
    expect(new Uint8Array(after!.messageBytes)).toEqual(new Uint8Array(before.messageBytes));
    expect(ed25519.verify(after!.signatures[address]!, new Uint8Array(before.messageBytes), ed25519.getPublicKey(seed))).toBe(true);
  });

  test("a wallet that sets its own priority fee on a sponsored transaction is accepted, so the sponsor still pays", async () => {
    for (const change of ["fee", "append"] as const) {
      const signer = walletSigner(fakeWallet(change), account);
      const before = tx(SPONSOR);
      const [after] = await signer.modifyAndSignTransactions([before as never]);
      expect(new Uint8Array(after!.messageBytes)).not.toEqual(new Uint8Array(before.messageBytes));
      expect(ed25519.verify(after!.signatures[address]!, new Uint8Array(after!.messageBytes), ed25519.getPublicKey(seed))).toBe(true);
      expect(getCompiledTransactionMessageDecoder().decode(after!.messageBytes).staticAccounts[0]).toBe(SPONSOR);
    }
  });

  test("a wallet that changes anything else in a sponsored transaction is refused, so the app can rebuild it with the wallet paying", async () => {
    const signer = walletSigner(fakeWallet("tamper"), account);
    await expect(signer.modifyAndSignTransactions([tx(SPONSOR) as never])).rejects.toBeInstanceOf(SignerChangedMessage);
  });

  test("while the wallet pays, it may change the message, and the result keeps its lifetime", async () => {
    const signer = walletSigner(fakeWallet("append"), account);
    mayChangeMessage.add(signer);
    try {
      const before = tx(address);
      const [after] = await signer.modifyAndSignTransactions([before as never]);
      expect(after!.messageBytes.length).toBeGreaterThan(before.messageBytes.length);
      expect((after as unknown as { lifetimeConstraint: { lastValidBlockHeight: bigint } }).lifetimeConstraint.lastValidBlockHeight).toBe(9n);
    } finally {
      mayChangeMessage.delete(signer);
    }
  });

  test("a wallet that changes who pays is refused even while it may change the message", async () => {
    const signer = walletSigner(fakeWallet("append"), account);
    mayChangeMessage.add(signer);
    try {
      await expect(signer.modifyAndSignTransactions([tx(SPONSOR) as never])).rejects.toThrow("changed who pays");
    } finally {
      mayChangeMessage.delete(signer);
    }
  });

  test("the budget check: another payer, another blockhash or a changed app instruction is more than a budget change", () => {
    const base = tx(SPONSOR);
    const fee = (b: Uint8Array) => {
      const m = getCompiledTransactionMessageDecoder().decode(b);
      const budget = m.staticAccounts.indexOf(BUDGET);
      return new Uint8Array(getCompiledTransactionMessageEncoder().encode({ ...m, instructions: m.instructions.map((ix) => (ix.programAddressIndex === budget ? { ...ix, data: Uint8Array.of(3, 9, 0, 0, 0, 0, 0, 0, 0) } : ix)) } as never));
    };
    expect(onlyBudgetChanged(base.messageBytes, fee(new Uint8Array(base.messageBytes)), SPONSOR)).toBe(true);
    expect(onlyBudgetChanged(base.messageBytes, base.messageBytes, address)).toBe(false);
    expect(onlyBudgetChanged(base.messageBytes, tx(SPONSOR, "So11111111111111111111111111111111111111112").messageBytes, SPONSOR)).toBe(false);
    expect(onlyBudgetChanged(tx(address).messageBytes, tx(SPONSOR).messageBytes, SPONSOR)).toBe(false);
  });
});

describe("the wallet list", () => {
  test("Solflare comes first, then Phantom, then every other wallet by name", () => {
    const names = ["Backpack", "Phantom", "Coinbase Wallet", "Solflare", "Glow"].map((name) => ({ name }));
    expect(names.sort(walletOrder).map((w) => w.name)).toEqual(["Solflare", "Phantom", "Backpack", "Coinbase Wallet", "Glow"]);
  });
});
