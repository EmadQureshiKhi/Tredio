"use client";
import type { Address, Instruction, TransactionSigner } from "@solana/kit";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, type Approve, auth, setReauth, setUserToken } from "@/lib/api";
import { explorerAddress } from "@/lib/config";
import { disablePush } from "@/lib/push";
import { onSelfPay } from "@/lib/solana/tx";
import { notify } from "@/lib/toast";
import AccountSheet from "./AccountSheet";
import { describeError } from "./errors";
import { setAccountHint } from "./hint";
import type { OwnerAction, OwnerRequest } from "./owner";
import { type PasskeyCheck, passkeysAvailable } from "./passkeys";
import { type ActiveAccount, AccountService, type Ceremony, type OwnerOptions, type PrivateIdentity, SessionExpiredError, type TradeContext, type TxResult } from "./service";
import { listWallets, onWalletsChange, type SolanaWallet } from "./wallets";

export { describeError } from "./errors";
export type { ActiveAccount, Ceremony, PrivateIdentity, TradeContext, TxResult } from "./service";

/** Mirrors backend/src/api/user-auth.ts signInMessage. */
export const SIGN_IN_DOMAIN = "tredio.bid";
export const signInMessage = (account: string, signer: string, issuedAt: number) => `Tredio sign-in\ndomain: ${SIGN_IN_DOMAIN}\naccount: ${account}\nkey: ${signer}\nissued: ${issuedAt}`;

export type AccountStatus = "loading" | "signed-out" | "working" | "session-expired" | "active";

/** A wallet the account sheet can offer. */
export interface WalletOption {
  name: string;
  icon: string;
}

/** The account the app trades with: a trading account owned by a wallet or a passkey, with this device's session. */
export interface Account {
  /** True once the account layer has restored whatever this device holds. */
  ready: boolean;
  /** True while the account can trade (an active session on this device). */
  authenticated: boolean;
  status: AccountStatus;
  kind: "passkey" | "wallet" | null;
  /** The trading account's address (a PDA). */
  address: string | undefined;
  session: ActiveAccount | null;
  /** With status session-expired: the account whose session ended on this device, and who owns it. */
  endedAccount: string | null;
  endedKind: "wallet" | "passkey" | null;
  /** True once Tredio's API accepted this account's sign-in (alerts, proposals, Autopilot). */
  backendReady: boolean;
  /** The caller identity and vault key, when this device holds them. */
  privateIdentity: PrivateIdentity | null;
  /** The ceremony running now and its stage, for the account sheet. */
  ceremony: Ceremony | null;
  /** Wallets on this page (Wallet Standard), Solflare and Phantom first. */
  wallets: WalletOption[];
  /** Whether passkey accounts work on this page, and why not; null until checked. */
  passkeys: PasskeyCheck | null;
  /** Opens the account sheet (connect, create, sign in, or inspect the account). */
  login(): void;
  connectWallet(name: string): Promise<void>;
  signUp(): Promise<void>;
  signIn(): Promise<void>;
  renewSession(): Promise<void>;
  /** Signs in to Tredio's API again with the session key (no prompt). */
  syncBackend(): Promise<void>;
  /** One prompt: rebuilds the private-data keys on this device. */
  unlockPrivate(): Promise<PrivateIdentity>;
  /** Prompt-free: a trade the session key signs and the sponsor pays for. */
  trade(build: (ctx: TradeContext) => Promise<Instruction[]>, computeUnits?: number): Promise<TxResult>;
  /** One wallet or passkey prompt: a session change or a withdrawal. */
  owner(action: OwnerRequest | OwnerAction, destination?: Address | null, opts?: OwnerOptions): Promise<TxResult>;
  /** The wallet as a signer (wallet accounts), for moving the wallet's own tokens. */
  walletSigner(): Promise<TransactionSigner>;
  /** The session key as a signer (draws faucet USDC and deposits it without a prompt). */
  sessionSigner(): TransactionSigner | null;
  /** One owner prompt: approves an API action a session alone may not take. */
  approve: Approve;
  logout(): Promise<void>;
  error: string | null;
}

const AccountContext = createContext<Account | null>(null);

/** How long a finished ceremony's checklist stays before the sheet shows the account. */
const DONE_HOLD_MS = 900;
const TOKEN_KEY = "tredio.api-token";

interface StoredToken {
  account: string;
  signer: string;
  token: string;
  expiresAt: number;
}

function storedToken(a: ActiveAccount): string | null {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    const t = raw ? (JSON.parse(raw) as StoredToken) : null;
    return t && t.account === a.address && t.signer === a.sessionKey && t.expiresAt > Date.now() / 1000 + 60 ? t.token : null;
  } catch {
    return null;
  }
}

function forgetToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Nothing stored.
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const walletOptions = (ws: SolanaWallet[]): WalletOption[] => ws.map((w) => ({ name: w.name, icon: w.icon }));

export default function AccountProvider({ children }: { children: React.ReactNode }) {
  const service = useRef<AccountService | null>(null);
  const [status, setStatus] = useState<AccountStatus>("loading");
  const [session, setSession] = useState<ActiveAccount | null>(null);
  const [ended, setEnded] = useState<{ account: string | null; kind: "wallet" | "passkey" | null }>({ account: null, kind: null });
  const [privateIdentity, setPrivateIdentity] = useState<PrivateIdentity | null>(null);
  const [backendReady, setBackendReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [ceremony, setCeremony] = useState<Ceremony | null>(null);
  const [wallets, setWallets] = useState<WalletOption[]>([]);
  const [passkeys, setPasskeys] = useState<PasskeyCheck | null>(null);
  const tokenRef = useRef<string | null>(null);

  const get = useCallback(() => {
    service.current ??= new AccountService();
    return service.current;
  }, []);

  // Wallets register themselves on the page, some after a moment: keep the list current.
  useEffect(() => {
    const refresh = () => setWallets(walletOptions(listWallets()));
    refresh();
    return onWalletsChange(refresh);
  }, []);

  // When a wallet pays a fee itself (it changed the sponsored transaction, or the sponsor is down), say so in one line.
  useEffect(() => {
    onSelfPay((why) =>
      notify.info(
        "Your wallet pays this fee",
        why === "changed"
          ? "Your wallet changed the transaction, so Tredio cannot pay for it. Approve it once more and your wallet pays the small SOL fee."
          : why === "unsponsored"
            ? "Tredio's sponsor does not pay for this kind of transaction, so your wallet pays the small SOL fee. Approve it once more."
            : "Tredio's sponsor is busy, so your wallet pays the small SOL fee this time. Approve it once more.",
      ),
    );
    return () => onSelfPay(null);
  }, []);

  useEffect(() => {
    if (sheetOpen && !passkeys) void passkeysAvailable().then(setPasskeys);
  }, [sheetOpen, passkeys]);

  /** Signs in to the API with the session key (no prompt), retried briefly while a new session reaches the API's view of the chain. */
  const connectBackend = useCallback(
    async (active: ActiveAccount, fresh = false): Promise<string | null> => {
      let token = fresh ? null : storedToken(active);
      for (let attempt = 0; !token; attempt++) {
        try {
          const issuedAt = Math.floor(Date.now() / 1000);
          const signed = await get().signForApi((signer) => signInMessage(active.address, signer, issuedAt));
          const res = await auth.session({ account: active.address, signer: signed.signer, issuedAt, signature: signed.signature });
          token = res.token;
          try {
            localStorage.setItem(TOKEN_KEY, JSON.stringify({ account: active.address, signer: signed.signer, token: res.token, expiresAt: res.expiresAt } satisfies StoredToken));
          } catch {
            // Private mode: the token lives in memory only.
          }
        } catch (e) {
          const settling = e instanceof ApiError && (e.status === 401 || e.status === 503);
          if (!settling || attempt >= 5) throw e;
          await sleep(1_500);
        }
      }
      tokenRef.current = token;
      setUserToken(token);
      setBackendReady(true);
      return token;
    },
    [get],
  );

  const expire = useCallback(() => {
    setEnded({ account: get().endedAccount, kind: get().endedKind });
    setSession(null);
    setBackendReady(false);
    setUserToken(null);
    setReauth(null);
    setStatus("session-expired");
  }, [get]);

  /** Makes `active` the app's account; resolves once the API sign-in settled (either way). */
  const activate = useCallback(
    (active: ActiveAccount | null): Promise<void> => {
      setSession(active);
      setPrivateIdentity(get().privateIdentity);
      setEnded({ account: null, kind: null });
      setStatus(active ? "active" : "signed-out");
      setReauth(active ? () => connectBackend(active, true) : null);
      return active ? connectBackend(active).then(() => undefined, () => setBackendReady(false)) : Promise.resolve();
    },
    [get, connectBackend],
  );

  useEffect(() => {
    let cancelled = false;
    get()
      .restore()
      .then((active) => {
        if (!cancelled) void activate(active);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof SessionExpiredError) expire();
        else setStatus("signed-out");
      });
    return () => {
      cancelled = true;
    };
  }, [get, activate, expire]);

  // The next visit paints the shell this one settled on: signed in (or ended), or signed out.
  useEffect(() => {
    if (status === "active" || status === "session-expired") setAccountHint(true);
    else if (status === "signed-out") setAccountHint(false);
  }, [status]);

  /** Runs a ceremony with its checklist; the last stage is the API sign-in. */
  const run = useCallback(
    async (fn: (progress: (c: Ceremony) => void) => Promise<ActiveAccount>, done: { title: string; description: string }) => {
      setError(null);
      setStatus("working");
      let flow: Ceremony["flow"] | null = null;
      try {
        const active = await fn((c) => {
          flow = c.flow;
          setCeremony(c);
        });
        if (flow) setCeremony({ flow, step: "sync" } as Ceremony);
        await activate(active);
        notify.success(done.title, done.description, explorerAddress(active.address));
        if (flow) {
          setCeremony({ flow, step: "done" } as Ceremony);
          await sleep(DONE_HOLD_MS);
        }
      } catch (e) {
        setError(describeError(e));
        const endedAccount = get().endedAccount;
        if (get().active) setStatus("active");
        else {
          setStatus(endedAccount ? "session-expired" : "signed-out");
          setEnded({ account: endedAccount, kind: get().endedKind });
        }
      } finally {
        setCeremony(null);
      }
    },
    [activate, get],
  );

  const week = "Trading works without prompts for a week.";
  const connectWallet = useCallback((name: string) => run((p) => get().connectWallet(name, p), { title: "Wallet connected", description: `${name} owns the account. ${week}` }), [get, run]);
  const signUp = useCallback(() => run((p) => get().signUp(p), { title: "Account created", description: `Your passkey owns the account. ${week}` }), [get, run]);
  const signIn = useCallback(() => run((p) => get().signIn(p), { title: "Signed in", description: week }), [get, run]);
  const renewSession = useCallback(() => run((p) => get().renewSession(p), { title: "Session renewed", description: "Trading works without prompts for another week." }), [get, run]);

  const syncBackend = useCallback(async () => {
    const active = get().active;
    if (!active) return;
    setError(null);
    try {
      await connectBackend(active, true);
    } catch (e) {
      setError(describeError(e));
    }
  }, [get, connectBackend]);

  const login = useCallback(() => {
    setError(null);
    setSheetOpen(true);
  }, []);

  const unlockPrivate = useCallback(async () => {
    const p = await get().unlockPrivate();
    setPrivateIdentity(p);
    return p;
  }, [get]);

  const logout = useCallback(async () => {
    // Forget everything this device holds first, so signing out holds even if the page closes the
    // moment after the click; the network calls below only tidy up and may never finish.
    const token = tokenRef.current;
    setReauth(null);
    forgetToken();
    tokenRef.current = null;
    setUserToken(null);
    setBackendReady(false);
    await get().logout();
    setSession(null);
    setEnded({ account: null, kind: null });
    setPrivateIdentity(null);
    setStatus("signed-out");
    notify.success("Signed out", "Your wallet or passkey signs you back in on any device.");
    // Free this browser's push endpoint, so the next account signed in here can use it, then end the API token.
    await disablePush(token ?? undefined).catch(() => {});
    if (token) await auth.revoke(token).catch(() => {});
  }, [get]);

  const trade = useCallback<Account["trade"]>(
    async (build, computeUnits) => {
      try {
        return await get().trade(build, computeUnits);
      } catch (e) {
        if (e instanceof SessionExpiredError) expire();
        throw e;
      }
    },
    [get, expire],
  );
  const owner = useCallback<Account["owner"]>(
    async (action, destination, opts) => {
      const r = await get().owner(action, destination, opts);
      // Revoking this device's own session ends it here too.
      if (!get().active) expire();
      return r;
    },
    [get, expire],
  );
  const walletSigner = useCallback(() => get().walletSigner(), [get]);
  const sessionSigner = useCallback(() => get().session, [get]);
  const approve = useCallback<Approve>((request) => get().approve(request), [get]);

  const value = useMemo<Account>(
    () => ({
      ready: status !== "loading",
      authenticated: status === "active" && session !== null,
      status,
      kind: session?.kind ?? null,
      address: session?.address,
      session,
      endedAccount: ended.account,
      endedKind: ended.kind,
      backendReady,
      privateIdentity,
      ceremony,
      wallets,
      passkeys,
      login,
      connectWallet,
      signUp,
      signIn,
      renewSession,
      syncBackend,
      unlockPrivate,
      trade,
      owner,
      walletSigner,
      sessionSigner,
      approve,
      logout,
      error,
    }),
    [status, session, ended, backendReady, privateIdentity, ceremony, wallets, passkeys, login, connectWallet, signUp, signIn, renewSession, syncBackend, unlockPrivate, trade, owner, walletSigner, sessionSigner, approve, logout, error],
  );

  return (
    <AccountContext.Provider value={value}>
      {children}
      <AccountSheet open={sheetOpen} onOpenChange={setSheetOpen} />
    </AccountContext.Provider>
  );
}

export function useAccount(): Account {
  const account = useContext(AccountContext);
  if (!account) throw new Error("useAccount must be used inside AccountProvider");
  return account;
}
