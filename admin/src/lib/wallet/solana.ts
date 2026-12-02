"use client";
import { SolanaSignMessage, type SolanaSignMessageFeature } from "@solana/wallet-standard-features";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, type StandardConnectFeature, StandardDisconnect, type StandardDisconnectFeature, StandardEvents, type StandardEventsFeature } from "@wallet-standard/features";
import { useSyncExternalStore } from "react";

/**
 * The admin's Solana wallet through the Wallet Standard (Solflare, Phantom, Backpack and any wallet
 * that registers on the page). Only the address and `solana:signMessage` are used: the console
 * never sends a transaction.
 */

type SigningWallet = Wallet & { features: StandardConnectFeature & SolanaSignMessageFeature & Partial<StandardDisconnectFeature & StandardEventsFeature> };

export interface WalletOption {
  name: string;
  icon: string;
}

export interface WalletState {
  /** False until the page has looked for wallets (and always on the server). */
  ready: boolean;
  wallets: WalletOption[];
  /** The connected wallet's name and address. */
  walletName: string | null;
  address: string | null;
  connecting: boolean;
  error: string | null;
}

const SERVER_STATE: WalletState = { ready: false, wallets: [], walletName: null, address: null, connecting: false, error: null };
const LAST_WALLET = "tredio-admin:wallet";
let state: WalletState = SERVER_STATE;
let started = false;
let current: { wallet: SigningWallet; account: WalletAccount } | null = null;
let stopEvents: (() => void) | null = null;
const listeners = new Set<() => void>();

function setState(patch: Partial<WalletState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

const usable = (w: Wallet): w is SigningWallet => {
  const f = w.features as Record<string, unknown>;
  return Boolean(f[StandardConnect] && f[SolanaSignMessage]);
};

/** Usable wallets on the page, Solflare first, then Phantom, then the rest by name. */
function available(): SigningWallet[] {
  const rank = (n: string) => (/solflare/i.test(n) ? 0 : /phantom/i.test(n) ? 1 : 2);
  return getWallets()
    .get()
    .filter(usable)
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

function refresh() {
  setState({ ready: true, wallets: available().map((w) => ({ name: w.name, icon: w.icon })) });
}

function start() {
  if (started || typeof window === "undefined") return;
  started = true;
  const w = getWallets();
  w.on("register", refresh);
  w.on("unregister", refresh);
  refresh();
  // Reconnect quietly to the wallet used last in this tab, if it trusts the page already.
  let last: string | null = null;
  try {
    last = window.sessionStorage.getItem(LAST_WALLET);
  } catch {
    last = null;
  }
  if (last) void connectWallet(last, true).catch(() => undefined);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  start();
  return () => {
    listeners.delete(listener);
  };
}

export function useWallet(): WalletState {
  return useSyncExternalStore(subscribe, () => state, () => SERVER_STATE);
}

const rejected = (e: unknown) => /reject|denied|cancel|closed|user/i.test(String((e as Error)?.message ?? e));

/** Connects the named wallet (one prompt unless it already trusts this page). */
export async function connectWallet(name: string, silent = false): Promise<void> {
  const wallet = available().find((w) => w.name === name);
  if (!wallet) {
    if (!silent) setState({ error: `${name} is not available in this browser.` });
    return;
  }
  setState({ connecting: !silent, error: null });
  try {
    const { accounts } = await wallet.features[StandardConnect].connect(silent ? { silent: true } : undefined);
    const account = accounts[0] ?? wallet.accounts[0];
    if (!account) throw new Error(`${wallet.name} shared no account.`);
    current = { wallet, account };
    stopEvents?.();
    stopEvents =
      wallet.features[StandardEvents]?.on("change", (p) => {
        if (!p.accounts) return;
        const next = p.accounts[0] ?? null;
        current = next ? { wallet, account: next } : null;
        setState({ address: next?.address ?? null, walletName: next ? wallet.name : null });
      }) ?? null;
    try {
      window.sessionStorage.setItem(LAST_WALLET, wallet.name);
    } catch {
      // Storage can be off; the wallet is then picked again after a reload.
    }
    setState({ walletName: wallet.name, address: account.address, connecting: false });
  } catch (e) {
    if (silent) {
      setState({ connecting: false });
      return;
    }
    setState({ connecting: false, error: rejected(e) ? `${wallet.name} was closed before it connected.` : e instanceof Error && e.message ? e.message : "The wallet did not connect." });
  }
}

export async function disconnectWallet(): Promise<void> {
  const c = current;
  current = null;
  stopEvents?.();
  stopEvents = null;
  try {
    window.sessionStorage.removeItem(LAST_WALLET);
  } catch {
    // Nothing to forget.
  }
  setState({ walletName: null, address: null });
  await c?.wallet.features[StandardDisconnect]?.disconnect().catch(() => undefined);
}

/** `solana:signMessage` by the connected account: the signature over the message's UTF-8 bytes, base64. */
export async function signMessage(message: string): Promise<{ address: string; signature: string }> {
  if (!current) throw new Error("Connect a wallet first.");
  const { wallet, account } = current;
  const [out] = await wallet.features[SolanaSignMessage].signMessage({ account, message: new TextEncoder().encode(message) });
  if (!out) throw new Error(`${wallet.name} returned no signature.`);
  // A wallet must sign the bytes it was given; one that prefixed or changed them would not verify.
  return { address: account.address, signature: btoa(String.fromCharCode(...out.signature)) };
}
