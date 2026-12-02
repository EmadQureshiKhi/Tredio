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
import { type SolanaWallet, walletSigner } from "../src/lib/account/wallets";
import { mayChangeMessage, SignerChangedMessage } from "../src/lib/solana/tx";

const seed = new Uint8Array(32).fill(7);
const address = getAddressDecoder().decode(ed25519.getPublicKey(seed));
const SPONSOR = "8Y6p2utz4KwTVkNDHwvuTSWmdxgVVi8jEPv42Qv19QvU" as Address;
const BUDGET = "ComputeBudget111111111111111111111111111111" as Address;

/** A transaction with `payer` as fee payer and the wallet as a second signer of a compute-budget instruction. */
function tx(payer: Address) {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 9n }, m),
    (m) => appendTransactionMessageInstructions([{ programAddress: BUDGET, accounts: [{ address, role: 2 }], data: Uint8Array.of(3, 1, 0, 0, 0, 0, 0, 0, 0) }], m),
  );
  return compileTransaction(msg);
}

/** A Wallet Standard wallet that signs in place, or first appends an instruction (as a wallet adding a priority fee does). */
function fakeWallet(changes: boolean): SolanaWallet {
  const signTransaction = async (...inputs: Array<{ transaction: Uint8Array }>) =>
    inputs.map((i) => {
      const t = getTransactionDecoder().decode(i.transaction);
      let message = new Uint8Array(t.messageBytes);
      if (changes) {
        const m = getCompiledTransactionMessageDecoder().decode(message);
        if (m.version !== 0) throw new Error("v0 only");
        const index = m.staticAccounts.indexOf(BUDGET);
        message = new Uint8Array(getCompiledTransactionMessageEncoder().encode({ ...m, instructions: [...m.instructions, { programAddressIndex: index, data: Uint8Array.of(4, 0, 0, 0, 4) }] }));
      }
      const signed = { messageBytes: message, signatures: { ...t.signatures, [address]: ed25519.sign(message, seed) } };
      return { signedTransaction: new Uint8Array(getTransactionEncoder().encode(signed as never)) };
    });
  return { name: changes ? "Changer" : "Plain", features: { "solana:signTransaction": { signTransaction } } } as unknown as SolanaWallet;
}

const account = { address, publicKey: ed25519.getPublicKey(seed), chains: [], features: [] } as never;

describe("wallet signer", () => {
  test("a wallet that signs in place adds only its signature to the sponsored transaction", async () => {
    const signer = walletSigner(fakeWallet(false), account);
    const before = tx(SPONSOR);
    const [after] = await signer.modifyAndSignTransactions([before as never]);
    expect(new Uint8Array(after!.messageBytes)).toEqual(new Uint8Array(before.messageBytes));
    expect(ed25519.verify(after!.signatures[address]!, new Uint8Array(before.messageBytes), ed25519.getPublicKey(seed))).toBe(true);
  });

  test("a wallet that changes a sponsored transaction is refused, so the app can rebuild it with the wallet paying", async () => {
    const signer = walletSigner(fakeWallet(true), account);
    await expect(signer.modifyAndSignTransactions([tx(SPONSOR) as never])).rejects.toBeInstanceOf(SignerChangedMessage);
  });

  test("while the wallet pays, it may change the message, and the result keeps its lifetime", async () => {
    const signer = walletSigner(fakeWallet(true), account);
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
    const signer = walletSigner(fakeWallet(true), account);
    mayChangeMessage.add(signer);
    try {
      await expect(signer.modifyAndSignTransactions([tx(SPONSOR) as never])).rejects.toThrow("changed who pays");
    } finally {
      mayChangeMessage.delete(signer);
    }
  });
});
