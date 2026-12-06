"use client";
import type { Address } from "@solana/kit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ALLOWANCE } from "@tredio/sdk/browser";
import { isAddress } from "@solana/kit";
import { Check, Copy, LogIn, LogOut } from "lucide-react";
import { useState } from "react";
import { Avatar } from "@/components/shell/AppShell";
import { Badge, Button, ErrorNote, ExplorerLink, Field, Num, Skeleton, TxStatus } from "@/components/ui";
import { useAccount } from "@/lib/account/AccountProvider";
import { ownerActions } from "@/lib/account/owner";
import { explorerAddress, USDC_DECIMALS } from "@/lib/config";
import { sponsorUsage } from "@/lib/solana/sponsor";
import { compact, countdown, shortAddress, tokenAmount, usdc } from "@/lib/format";
import { useUsdcBalance } from "@/lib/hooks/queries";
import { useCopy } from "@/lib/hooks/useCopy";
import { parseAmount } from "@/lib/trade/math";
import { useTx } from "@/lib/trade/useTx";
import { confirmNote } from "@/features/trend/ticket";
import { Section, SettingRow } from "./Section";
import { SessionsList } from "./SessionsList";

const when = (sec: number) => new Date(sec * 1000).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** The account: its address and owner, its sessions on chain (with revoke), withdrawals, private keys and this device. */
export function AccountSection() {
  const account = useAccount();
  const s = account.session;
  return (
    <Section
      id="account"
      title="Account"
      description={s?.kind === "wallet" ? `A trading account on Solana owned by ${s.walletName ?? "your wallet"}. The wallet approves withdrawals and session changes; the session trades.` : "A trading account on Solana owned by your passkey. No seed phrase; your passkey finds it again on any device."}
    >
      {!account.ready ? (
        <Skeleton className="h-28 rounded-2xl" />
      ) : !account.authenticated || !s ? (
        <div className="flex flex-col gap-3">
          <p className="text-[13.5px] text-text-2">{account.status === "session-expired" ? "Your trading session ended. One confirmation starts a new week." : "You are signed out."}</p>
          <Button className="self-start" icon={<LogIn className="size-4" aria-hidden />} onClick={account.login}>
            {account.status === "session-expired" ? "Renew session" : "Sign in"}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col">
          <AddressRow address={s.address} />
          <SettingRow label="Owner" hint={s.kind === "wallet" ? "The wallet that controls this account." : "The passkey that controls this account (its public key)."}>
            <span className="num flex min-w-0 items-center gap-1.5 font-mono text-[13px] text-text-2">
              {s.kind === "wallet" ? (
                <>
                  <Badge>{s.walletName ?? "Wallet"}</Badge>
                  <span className="truncate">{shortAddress(s.owner)}</span>
                  <ExplorerLink href={explorerAddress(s.owner)} size="icon" />
                </>
              ) : (
                <>
                  <Badge>Passkey</Badge>
                  <span className="truncate">{s.owner.slice(0, 8)}...{s.owner.slice(-6)}</span>
                </>
              )}
            </span>
          </SettingRow>
          <SessionRow />
          <AllowanceRow />
          <SettingRow top label="Sessions" hint="Keys this account trusts to trade: this device, other devices you signed in on, and Autopilot. Each is limited on chain to trading actions, an expiry and a daily USDC cap, and can never withdraw.">
            <div className="w-full sm:w-[360px]">
              <SessionsList />
            </div>
          </SettingRow>
          <Withdraw />
          <SettingRow label="Private keys" hint={`Caller identity and notes key, derived from ${s.kind === "wallet" ? "a signature your wallet makes" : "your passkey"} and kept wrapped on this device.`}>
            {account.privateIdentity ? <Badge tone="primary">On this device</Badge> : <UnlockButton />}
          </SettingRow>
          {account.error ? <ErrorNote message={account.error} className="mt-1" /> : null}
          <SettingRow label="This device" hint="Signing out deletes the session key stored here. Your account and funds stay; your wallet or passkey brings them back.">
            <Button size="sm" tone="ghost" icon={<LogOut className="size-4" aria-hidden />} onClick={() => void account.logout()}>
              Sign out
            </Button>
          </SettingRow>
        </div>
      )}
    </Section>
  );
}

function AddressRow({ address }: { address: string }) {
  const { copied, copy } = useCopy();
  return (
    <SettingRow label="Account" hint="Your trading account's address on Solana: a program account that holds your USDC and positions.">
      <span className="flex min-w-0 items-center gap-2">
        <Avatar address={address} size={20} />
        <button type="button" onClick={() => void copy(address, "Account copied")} className="num flex min-w-0 items-center gap-1.5 font-mono text-[13px] text-text hover:text-primary" aria-label="Copy account address" data-testid="settings-address">
          <span className="truncate">{shortAddress(address)}</span>
          {copied ? <Check className="size-3.5 shrink-0 text-up" aria-hidden /> : <Copy className="size-3.5 shrink-0 text-text-3" aria-hidden />}
        </button>
        <ExplorerLink href={explorerAddress(address)} size="icon" />
      </span>
    </SettingRow>
  );
}

function SessionRow() {
  const account = useAccount();
  const s = account.session!;
  const [busy, setBusy] = useState(false);
  return (
    <SettingRow label="Trading session" hint={`This device trades without a prompt, moving up to ${usdc(Number(s.dailyLimit) / 1e6)} USDC a day, until ${when(s.validUntil)}.`}>
      <Badge tone="up">{countdown(s.validUntil)} left</Badge>
      <Button
        size="sm"
        tone="secondary"
        loading={busy}
        onClick={async () => {
          setBusy(true);
          await account.renewSession();
          setBusy(false);
        }}
        data-testid="renew-session"
      >
        Renew
      </Button>
    </SettingRow>
  );
}

/**
 * What the sponsor pays for this account (apps/relayer, the SDK's standing.ts): a new account's
 * allowance is small, and every day with trades and every 100 USDC traded add to it, up to a ceiling.
 */
function AllowanceRow() {
  const s = useAccount().session!;
  // A session granted seconds ago counts under its own key until the indexer places it with its
  // account: asked again every 10 seconds until then, every minute after.
  const usage = useQuery({ queryKey: ["sponsor-usage", s.sessionKey], queryFn: () => sponsorUsage(s.sessionKey), refetchInterval: (q) => (q.state.data?.standing && !q.state.data.account ? 10_000 : 60_000), staleTime: 5_000 });
  const a = ALLOWANCE;
  const hint = `Tredio pays your fees and rent. A new account starts with ${a.start.perDay} transactions a day; each day you trade adds ${a.perActiveDay.perDay}, and every 100 USDC traded adds ${a.per100Usdc.perDay} (${a.volumeMax.perDay} at most), up to ${a.max.perDay.toLocaleString("en-US")} a day.`;
  const u = usage.data;
  return (
    <SettingRow label="Free transactions" hint={hint}>
      {usage.isPending ? (
        <Skeleton className="h-6 w-40 rounded-full" />
      ) : !u ? (
        <span className="text-[13px] text-text-3">Not available right now</span>
      ) : (
        <span className="flex flex-col items-start gap-1 sm:items-end" data-testid="free-transactions">
          <span className="text-[13.5px] text-text">
            <Num value={Math.max(0, u.limits.perDay - u.lastDay)} format={{ maximumFractionDigits: 0 }} className="font-strong" testId="free-left" />
            {" of "}
            <Num value={u.limits.perDay} format={{ maximumFractionDigits: 0 }} testId="free-limit" />
            {" left today"}
          </span>
          {/* Without a standing the sponsor applies flat terms per key, which do not grow. */}
          {u.standing ? (
            <span className="text-[12.5px] text-text-3">
              {!u.account
                ? "Joins your account's allowance in a few seconds"
                : u.standing.activeDays > 0
                  ? `${u.standing.activeDays} ${u.standing.activeDays === 1 ? "day" : "days"} with trades, ${compact(u.standing.volumeUsdc)} USDC traded`
                  : "Grows from your first trade"}
            </span>
          ) : null}
        </span>
      )}
    </SettingRow>
  );
}

/** USDC out of the account: to the owning wallet, or (passkey accounts) to any Solana address. */
function Withdraw() {
  const account = useAccount();
  const s = account.session!;
  const qc = useQueryClient();
  const balance = useUsdcBalance(s.address);
  const tx = useTx();
  const [text, setText] = useState("");
  const [to, setTo] = useState("");
  const amount = parseAmount(text, USDC_DECIMALS);
  const wallet = s.kind === "wallet";
  const destination = wallet ? s.owner : to.trim();
  const badDestination = !wallet && destination !== "" && !isAddress(destination);
  const tooMuch = amount !== null && balance.data !== undefined && amount > balance.data.raw;
  const run = async () => {
    if (!amount || !destination || badDestination) return;
    const r = await tx.run(() => account.owner(ownerActions.withdraw(amount), destination as Address), { action: "Withdraw USDC", done: `Withdrew ${usdc(Number(amount) / 1e6)} USDC`, pending: confirmNote(account.kind, true) });
    if (r) {
      setText("");
      void qc.invalidateQueries({ queryKey: ["account"] });
    }
  };
  return (
    <SettingRow top label="Withdraw" hint={wallet ? `USDC goes to your wallet, ${shortAddress(s.owner)}. Your wallet approves it.` : "USDC goes to any Solana address you name. Your passkey approves it."}>
      <div className="flex w-full flex-col gap-2 sm:w-[360px]">
        {wallet ? null : <Field label="To" placeholder="A Solana address" value={to} onChange={(e) => setTo(e.target.value.trim())} error={badDestination ? "Not a Solana address" : null} autoComplete="off" data-testid="withdraw-to" />}
        <Field
          label="Amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.00"
          value={text}
          onChange={(e) => setText(e.target.value.replace(/[^\d.,]/g, ""))}
          suffix="USDC"
          error={tooMuch ? "More than your balance" : null}
          action={
            balance.data ? (
              <button type="button" onClick={() => setText(tokenAmount(balance.data!.raw, 6, 6).replace(/,/g, ""))} className="num text-[12px] text-text-3 transition-colors hover:text-text">
                Balance {tokenAmount(balance.data.raw, 6)} <span className="ml-1 font-strong text-primary">Max</span>
              </button>
            ) : undefined
          }
          data-testid="withdraw-amount"
        />
        <Button tone="secondary" disabled={!amount || tooMuch || !destination || badDestination} loading={tx.busy} onClick={() => void run()} data-testid="withdraw-submit">
          Withdraw
        </Button>
        <TxStatus tx={tx} filledLabel="Withdrawn" />
      </div>
    </SettingRow>
  );
}

function UnlockButton() {
  const account = useAccount();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="flex flex-col items-end gap-1">
      <Button
        size="sm"
        tone="secondary"
        loading={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await account.unlockPrivate();
          } catch (e) {
            setError(e instanceof Error ? e.message : "Could not unlock");
          }
          setBusy(false);
        }}
      >
        Unlock on this device
      </Button>
      {error ? <span className="max-w-[260px] text-right text-[12px] text-down">{error}</span> : null}
    </span>
  );
}
