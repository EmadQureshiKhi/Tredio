import { type Address, getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder, type TransactionModifyingSigner } from "@solana/kit";
import { SolanaSignMessage, type SolanaSignMessageFeature, SolanaSignTransaction, type SolanaSignTransactionFeature } from "@solana/wallet-standard-features";
import { getWallets } from "@wallet-standard/app";
import type { IdentifierString, Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, type StandardConnectFeature, StandardDisconnect, type StandardDisconnectFeature, StandardEvents, type StandardEventsFeature } from "@wallet-standard/features";
import { CLUSTER } from "@/lib/config";
import { base64Encode, utf8 } from "@/lib/solana/encoding";
import { onlyBudgetChanged } from "@/lib/solana/budget-change";
import { mayChangeMessage, SignerChangedMessage, SPONSOR } from "@/lib/solana/tx";

/**
 * Solana wallets through the Wallet Standard: Solflare, Phantom, Backpack and any wallet that
 * registers itself on the page. A wallet here needs `standard:connect`, `solana:signTransaction`
 * and `solana:signMessage`, and the cluster this app runs on. It signs transactions the sponsor
 * pays for (the wallet is a co-signer, not the fee payer), and the app's session grant.
 */

export const CHAIN: IdentifierString = `solana:${CLUSTER}`;

export type SolanaWallet = Wallet & { features: StandardConnectFeature & SolanaSignTransactionFeature & SolanaSignMessageFeature & Partial<StandardDisconnectFeature & StandardEventsFeature> };

/** The wallet asked to sign something it may not change changed it, or answered for another key. */
export class WalletError extends Error {}
/** The user closed the wallet's prompt. */
export class WalletRejected extends Error {}

export function isUsable(w: Wallet): w is SolanaWallet {
  const f = w.features as Record<string, unknown>;
  return Boolean(f[StandardConnect] && f[SolanaSignTransaction] && f[SolanaSignMessage]) && (w.chains.length === 0 || w.chains.some((c) => c === CHAIN || c === "solana:devnet" || c === "solana:mainnet"));
}

/** The order wallets are offered in: Solflare first, then Phantom, then the rest by name. */
export function walletOrder(a: { name: string }, b: { name: string }): number {
  const rank = (n: string) => (/solflare/i.test(n) ? 0 : /phantom/i.test(n) ? 1 : 2);
  return rank(a.name) - rank(b.name) || a.name.localeCompare(b.name);
}

/** Wallets on this page that Tredio can use, in `walletOrder`. */
export function listWallets(): SolanaWallet[] {
  if (typeof window === "undefined") return [];
  return getWallets().get().filter(isUsable).sort(walletOrder);
}

/** Calls `cb` whenever a wallet registers or leaves; returns the unsubscribe. */
export function onWalletsChange(cb: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const w = getWallets();
  const a = w.on("register", cb);
  const b = w.on("unregister", cb);
  return () => {
    a();
    b();
  };
}

export const findWallet = (name: string) => listWallets().find((w) => w.name === name) ?? null;

const rejected = (e: unknown) => /reject|denied|cancel|closed|user/i.test(String((e as Error)?.message ?? e));

/** Connects (one prompt unless the wallet already trusts this site) and returns its first account. */
export async function connect(wallet: SolanaWallet, silent = false): Promise<WalletAccount> {
  try {
    const { accounts } = await wallet.features[StandardConnect].connect(silent ? { silent: true } : undefined);
    const account = accounts[0] ?? wallet.accounts[0];
    if (!account) throw new WalletError(`${wallet.name} shared no account.`);
    return account;
  } catch (e) {
    if (e instanceof WalletError) throw e;
    if (rejected(e)) throw new WalletRejected(`${wallet.name} was closed before it connected.`);
    throw e;
  }
}

export async function disconnect(wallet: SolanaWallet): Promise<void> {
  await wallet.features[StandardDisconnect]?.disconnect().catch(() => undefined);
}

/** Calls `cb` when the wallet switches or drops accounts; returns the unsubscribe. */
export function onAccountsChange(wallet: SolanaWallet, cb: (accounts: readonly WalletAccount[]) => void): () => void {
  const events = wallet.features[StandardEvents];
  if (!events) return () => undefined;
  return events.on("change", (p) => {
    if (p.accounts) cb(p.accounts);
  });
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The wallet as a transaction signer. It signs before any other signer, so the others sign what it
 * returns. While the sponsor pays, the wallet must sign the exact message the app built: one that
 * comes back changed beyond its compute budget (a guard instruction, another payer) throws `SignerChangedMessage`, and
 * `execute` rebuilds the transaction with the wallet paying. While the wallet pays (`mayChangeMessage`),
 * it may change the message as long as it stays the fee payer and signs it.
 */
export function walletSigner(wallet: SolanaWallet, account: WalletAccount): TransactionModifyingSigner {
  const address = account.address as Address;
  const signer: TransactionModifyingSigner = {
    address,
    async modifyAndSignTransactions(txs) {
      const enc = getTransactionEncoder();
      const dec = getTransactionDecoder();
      let outputs;
      try {
        outputs = await wallet.features[SolanaSignTransaction].signTransaction(...txs.map((tx) => ({ account, transaction: new Uint8Array(enc.encode(tx)), chain: CHAIN })));
      } catch (e) {
        if (rejected(e)) throw new WalletRejected("The wallet's request was declined. Nothing was sent.");
        throw e;
      }
      return outputs.map((o, i) => {
        const before = txs[i]!;
        const signed = dec.decode(o.signedTransaction);
        if (!signed.signatures[address]) throw new WalletError(`${wallet.name} did not sign with ${address}.`);
        if (same(new Uint8Array(signed.messageBytes), new Uint8Array(before.messageBytes))) {
          // Unchanged: keep the other signatures already on it, add the wallet's.
          return Object.freeze({ ...before, signatures: Object.freeze({ ...before.signatures, [address]: signed.signatures[address] }) }) as never;
        }
        const message = getCompiledTransactionMessageDecoder().decode(signed.messageBytes);
        const lifetimeOf = () => (before as { lifetimeConstraint?: { lastValidBlockHeight: bigint } }).lifetimeConstraint;
        if (!mayChangeMessage.has(signer)) {
          // Wallets such as Solflare set their own priority fee. While the sponsor pays, that is the one
          // change allowed: everything else must be exactly what the app built, and the sponsor still
          // simulates the transaction and caps the fee before it co-signs.
          if (!onlyBudgetChanged(before.messageBytes, signed.messageBytes, SPONSOR)) throw new SignerChangedMessage(`${wallet.name} changed the transaction before signing it.`);
          return Object.freeze({ ...signed, lifetimeConstraint: { blockhash: message.lifetimeToken, lastValidBlockHeight: lifetimeOf()?.lastValidBlockHeight ?? 0n } }) as never;
        }
        if (message.staticAccounts[0] !== address) throw new WalletError(`${wallet.name} changed who pays for the transaction, so it was not sent.`);
        return Object.freeze({ ...signed, lifetimeConstraint: { blockhash: message.lifetimeToken, lastValidBlockHeight: lifetimeOf()?.lastValidBlockHeight ?? 0n } }) as never;
      });
    },
  };
  return signer;
}

/** Signs a UTF-8 message with the wallet (one prompt); the signature is base64. */
export async function signText(wallet: SolanaWallet, account: WalletAccount, message: string): Promise<string> {
  try {
    const [out] = await wallet.features[SolanaSignMessage].signMessage({ account, message: utf8(message) });
    if (!out) throw new WalletError(`${wallet.name} returned no signature.`);
    return base64Encode(out.signature);
  } catch (e) {
    if (e instanceof WalletError) throw e;
    if (rejected(e)) throw new WalletRejected("The wallet's request was declined.");
    throw e;
  }
}
