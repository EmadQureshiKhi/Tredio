"use client";
import { Check, Copy, Fingerprint, KeyRound, Loader2, LogOut, Settings, ShieldCheck, Timer, Wallet } from "lucide-react";
import { useState } from "react";
import { Badge, Button, ButtonLink, cn, DrawnCheck, ErrorNote, ExplorerLink, Sheet } from "@/components/ui";
import { explorerAddress } from "@/lib/config";
import { shortAddress, usdc } from "@/lib/format";
import { useCopy } from "@/lib/hooks/useCopy";
import { WaitlistEntry } from "@/features/waitlist/WaitlistEntry";
import { useAccount, type WalletOption } from "./AccountProvider";
import type { Ceremony } from "./service";

function formatUntil(seconds: number) {
  return new Date(seconds * 1000).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

type Step = { step: Ceremony["step"]; title: string; note: string };

const STEPS: Record<Ceremony["flow"], Step[]> = {
  wallet: [
    { step: "connect", title: "Connect your wallet", note: "Your wallet shares its address with Tredio." },
    { step: "approve", title: "Approve your trading account", note: "One signature opens your account and a week-long trading session. Tredio pays the fees." },
    { step: "sync", title: "Sync with Tredio", note: "So alerts, proposals and your history know your account." },
  ],
  "sign-up": [
    { step: "passkey", title: "Create your passkey", note: "Confirm with Face ID, Touch ID or your device's PIN." },
    { step: "confirm", title: "Approve your account", note: "Your passkey signs the account's first request: a week-long trading session." },
    { step: "account", title: "Open your account on Solana", note: "Tredio pays the fees and the rent." },
    { step: "sync", title: "Sync with Tredio", note: "So alerts, proposals and your history know your account." },
  ],
  "sign-in": [
    { step: "find", title: "Find your account", note: "Your passkey's signature names the account it owns." },
    { step: "confirm", title: "Approve a trading session", note: "One more passkey confirmation: a week of trades without prompts." },
    { step: "session", title: "Grant it on Solana", note: "Tredio pays the fee." },
    { step: "sync", title: "Sync with Tredio", note: "So alerts, proposals and your history know your account." },
  ],
  renew: [
    { step: "confirm", title: "Approve a new session", note: "One confirmation: another week of trades without prompts." },
    { step: "session", title: "Grant it on Solana", note: "Tredio pays the fee." },
    { step: "sync", title: "Sync with Tredio", note: "Signing in again with the session key." },
  ],
};

/** A ceremony as it happens: each real stage checks off as it completes. */
function Checklist({ ceremony }: { ceremony: Ceremony }) {
  const steps = STEPS[ceremony.flow];
  const at = ceremony.step === "done" ? steps.length : steps.findIndex((s) => s.step === ceremony.step);
  return (
    <ol className="flex flex-col gap-1 rounded-2xl border border-line bg-surface-2 p-2" aria-label="Progress" data-testid="signup-steps" data-step={ceremony.step} data-flow={ceremony.flow}>
      {steps.map((s, i) => {
        const state = i < at ? "done" : i === at ? "active" : "waiting";
        return (
          <li key={s.step} className="flex items-start gap-3 rounded-xl px-2.5 py-2.5" aria-current={state === "active" ? "step" : undefined}>
            <span
              className={cn(
                "mt-px flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-300",
                state === "done" ? "bg-up-soft text-up" : state === "active" ? "bg-primary-soft text-primary" : "border border-line text-text-3",
              )}
            >
              {state === "done" ? <DrawnCheck className="size-3.5" /> : state === "active" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <span className="num text-[11px]">{i + 1}</span>}
            </span>
            <span className="min-w-0">
              <span className={cn("block font-strong text-[14px] leading-6 transition-colors duration-300", state === "waiting" ? "text-text-3" : "text-text")}>{s.title}</span>
              <span className={cn("block text-[12.5px] leading-[18px] transition-colors duration-300", state === "waiting" ? "text-text-3" : "text-text-2")}>{s.note}</span>
              {state === "active" && ceremony.check !== undefined && ceremony.check < 1 ? (
                <span className="mt-1 block text-[12.5px] leading-[18px] text-text-2" data-testid="signup-check" role="status">
                  A quick check that keeps fake accounts out: <span className="num">{Math.round(ceremony.check * 100)}%</span>
                </span>
              ) : null}
            </span>
            <span className="sr-only">{state === "done" ? "done" : state === "active" ? "in progress" : "waiting"}</span>
          </li>
        );
      })}
    </ol>
  );
}

const TITLES: Record<Ceremony["flow"], [string, string]> = {
  wallet: ["Connecting your wallet", "You are in"],
  "sign-up": ["Creating your account", "You are in"],
  "sign-in": ["Signing in", "You are in"],
  renew: ["Renewing your session", "Session renewed"],
};

/** Connect, create, sign in, renew, and inspect the account. */
export default function AccountSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const account = useAccount();
  const { status, session, error, ceremony } = account;
  const working = status === "working";
  const active = status === "active" && session && !ceremony;

  const title = ceremony ? TITLES[ceremony.flow][ceremony.step === "done" ? 1 : 0] : active ? "Your Tredio account" : status === "session-expired" ? "Renew your session" : "Trade the world's attention";
  const description = ceremony
    ? "You confirm, Tredio does the rest. No SOL needed."
    : active
      ? session.kind === "wallet"
        ? `A trading account owned by ${session.walletName ?? "your wallet"}.`
        : "A trading account owned by your passkey."
      : status === "session-expired"
        ? "One confirmation starts a new week of trading without prompts."
        : "Connect a Solana wallet or use a passkey. Tredio pays every fee.";

  return (
    <Sheet open={open} onOpenChange={onOpenChange} busy={working} testId="account-sheet" title={title} description={description}>
      <div className="flex flex-col gap-5">
        {ceremony ? <Checklist ceremony={ceremony} /> : active ? <ActiveView onClose={() => onOpenChange(false)} /> : status === "session-expired" ? <Expired /> : <SignedOut />}
        {error ? <ErrorNote message={error} className="[&_p]:text-[13px]" /> : null}
        {error ? (
          <span data-testid="account-error" className="sr-only">
            {error}
          </span>
        ) : null}
      </div>
    </Sheet>
  );
}

function AddressPill({ address }: { address: string }) {
  const { copied, copy } = useCopy();
  return (
    <button
      type="button"
      onClick={() => void copy(address, "Account copied")}
      data-testid="account-address"
      data-address={address}
      className="num flex max-w-full items-center gap-2 rounded-lg border border-line bg-surface px-3 py-1.5 font-mono text-[13px] text-text-2 transition-colors hover:text-text"
    >
      <span className="truncate">{shortAddress(address)}</span>
      {copied ? <Check className="size-3.5 shrink-0 text-up" aria-hidden /> : <Copy className="size-3.5 shrink-0" aria-hidden />}
      <span className="sr-only">Copy account address</span>
    </button>
  );
}

function ActiveView({ onClose }: { onClose: () => void }) {
  const { session, backendReady, logout } = useAccount();
  if (!session) return null;
  const wallet = session.kind === "wallet";
  return (
    <>
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-line bg-surface-2 px-4 py-5 text-center">
        <div className="flex size-12 items-center justify-center rounded-full bg-primary-soft text-primary">{wallet ? <Wallet className="size-6" aria-hidden /> : <ShieldCheck className="size-6" aria-hidden />}</div>
        <AddressPill address={session.address} />
        <p className="text-[12.5px] leading-[18px] text-text-3">
          {wallet ? (
            <>
              Owned by <span className="num font-mono text-text-2">{shortAddress(session.owner)}</span>
            </>
          ) : (
            "Owned by your passkey"
          )}
        </p>
        <div className="flex flex-wrap justify-center gap-1.5">
          <Badge tone="up">No SOL needed</Badge>
          <Badge tone={backendReady ? "primary" : "neutral"}>{backendReady ? "Synced" : "Connecting"}</Badge>
        </div>
      </div>
      <div className="flex items-start gap-3 rounded-2xl border border-line p-4">
        <Timer className="mt-0.5 size-[18px] shrink-0 text-primary" aria-hidden />
        <p className="text-[13.5px] leading-5 text-text-2">
          Trading works without prompts until <span className="text-text">{formatUntil(session.validUntil)}</span>, moving up to {usdc(Number(session.dailyLimit) / 1e6)} USDC a day. Withdrawals and session changes always ask{" "}
          {wallet ? "your wallet" : "your passkey"}.
        </p>
      </div>
      <WaitlistEntry account={session.address} onOpen={onClose} />
      <div className="flex flex-col gap-2">
        <ButtonLink href="/settings" tone="secondary" block onClick={onClose}>
          <Settings className="size-4" aria-hidden />
          Settings
        </ButtonLink>
        <ExplorerLink href={explorerAddress(session.address)} className="justify-center self-center py-1 text-[13px] text-text-2" testId="account-explorer" />
        <Button tone="secondary" block icon={<LogOut className="size-4" aria-hidden />} onClick={() => void logout()}>
          Sign out on this device
        </Button>
      </div>
    </>
  );
}

function Expired() {
  const { renewSession, endedAccount, endedKind, status } = useAccount();
  return (
    <>
      <p className="text-[14px] leading-6 text-text-2">
        The trading session on this device ended
        {endedAccount ? (
          <>
            {" "}
            for <span className="num font-mono text-[13px] text-text">{shortAddress(endedAccount)}</span>
          </>
        ) : null}
        . One confirmation starts a new one; your funds and positions are where you left them.
      </p>
      <Button size="lg" block loading={status === "working"} icon={endedKind === "wallet" ? <Wallet className="size-[18px]" aria-hidden /> : <Fingerprint className="size-[18px]" aria-hidden />} onClick={() => void renewSession()} data-testid="renew-session">
        {endedKind === "wallet" ? "Renew with your wallet" : "Renew with passkey"}
      </Button>
      <SignedOut compact />
    </>
  );
}

function WalletButton({ wallet, working, chosen, onPick }: { wallet: WalletOption; working: boolean; chosen: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      disabled={working}
      data-testid="connect-wallet"
      data-wallet={wallet.name}
      className="flex h-12 w-full items-center gap-3 rounded-2xl border border-line bg-surface-2 px-4 text-left font-strong text-[15px] text-text transition-[background-color,border-color,transform] duration-150 hover:border-line-strong hover:bg-surface-3 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={wallet.icon} alt="" className="size-6 shrink-0 rounded-md" />
      <span className="min-w-0 flex-1 truncate">{wallet.name}</span>
      {working && chosen ? <Loader2 className="size-4 animate-spin text-text-2" aria-hidden /> : null}
    </button>
  );
}

function SignedOut({ compact = false }: { compact?: boolean }) {
  const { status, wallets, passkeys, connectWallet, signUp, signIn } = useAccount();
  const working = status === "working";
  // The spinner sits on the way in that was chosen; the others wait, disabled.
  const [chosen, setChosen] = useState<string>("");
  return (
    <>
      {compact ? null : (
        <ul className="flex flex-col gap-3 text-[13.5px] leading-5 text-text-2">
          <li className="flex gap-3">
            <Wallet className="mt-0.5 size-[18px] shrink-0 text-primary" aria-hidden />
            One signature opens your trading account and a week-long session: trades then need no prompts.
          </li>
          <li className="flex gap-3">
            <ShieldCheck className="mt-0.5 size-[18px] shrink-0 text-primary" aria-hidden />
            Tredio pays every fee and rent. The session is capped on chain at 500 USDC a day and can never withdraw.
          </li>
        </ul>
      )}
      <div className={cn("flex flex-col gap-2", compact && "border-t border-line pt-4")}>
        {compact ? <p className="text-[12.5px] text-text-3">Or use another account</p> : null}
        {wallets.length > 0 ? (
          wallets.map((w) => (
            <WalletButton
              key={w.name}
              wallet={w}
              working={working}
              chosen={chosen === w.name}
              onPick={() => {
                setChosen(w.name);
                void connectWallet(w.name);
              }}
            />
          ))
        ) : (
          <div className="flex flex-col gap-2 rounded-2xl border border-line p-4" data-testid="no-wallet">
            <p className="text-[13.5px] leading-5 text-text-2">No Solana wallet found in this browser. Install Solflare or Phantom, then reload this page.</p>
            <a href="https://solflare.com/download" target="_blank" rel="noreferrer" className="self-start font-strong text-[13.5px] text-primary hover:underline">
              Get Solflare
            </a>
          </div>
        )}
      </div>
      <div className="flex flex-col gap-2 border-t border-line pt-4">
        {passkeys?.ok ? (
          <>
            <Button
              tone="secondary"
              block
              loading={working && chosen === "create"}
              disabled={working && chosen !== "create"}
              data-testid="create-account"
              icon={<Fingerprint className="size-4" aria-hidden />}
              onClick={() => {
                setChosen("create");
                void signUp();
              }}
            >
              Create an account with a passkey
            </Button>
            <Button
              tone="ghost"
              block
              loading={working && chosen === "passkey"}
              disabled={working && chosen !== "passkey"}
              data-testid="sign-in"
              icon={<KeyRound className="size-4" aria-hidden />}
              onClick={() => {
                setChosen("passkey");
                void signIn();
              }}
            >
              I already have a passkey
            </Button>
          </>
        ) : (
          <p className="flex items-start gap-2 text-[12.5px] leading-[18px] text-text-3" data-testid="passkeys-off">
            <Fingerprint className="mt-px size-3.5 shrink-0" aria-hidden />
            {passkeys ? passkeys.reason : "Checking passkey support..."}
          </p>
        )}
      </div>
    </>
  );
}
