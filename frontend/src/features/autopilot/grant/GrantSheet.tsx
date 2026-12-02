"use client";
import type { Address } from "@solana/kit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import { useState } from "react";
import { Button, ErrorNote, Field, Row, Segmented, Sheet, Skeleton, TxStatus } from "@/components/ui";
import { useAccount } from "@/lib/account/AccountProvider";
import { ownerActions } from "@/lib/account/owner";
import { ApiError, autopilot } from "@/lib/api";
import { countdown, usdc } from "@/lib/format";
import { useTradingAccount } from "@/lib/hooks/queries";
import { useTx } from "@/lib/trade/useTx";
import { confirmNote, Note } from "@/features/trend/ticket";
import { SessionsList } from "@/features/settings/SessionsList";
import { useNow } from "@/features/portfolio/parts";
import { type GrantView, loadGrant, useGrant } from "../shared/data";

/**
 * Autopilot's access to the account: a session the account's owner grants on chain to the
 * executor's key (`GrantSession`, one wallet or passkey prompt), with Autopilot's actions only, an
 * expiry and a daily USDC cap the program enforces. The API records the request first and confirms
 * the grant by reading the account on chain; revoking is one more owner prompt.
 */

/** Attention perps go up to 3x (perps.rs). */
export const SESSION_MAX_LEVERAGE = 3;

const DAYS = [
  { value: "1", label: "1 day" },
  { value: "7", label: "7 days" },
  { value: "14", label: "14 days" },
  { value: "30", label: "30 days" },
] as const;
type Days = (typeof DAYS)[number]["value"];

/** An empty session slot's key. */
const NO_KEY = "11111111111111111111111111111111";

/** The largest daily cap the sheet offers, in USDC. */
const MAX_DAILY_CAP = 100_000;

/** Reads the API's view of the grant until it matches the chain (the API reads at its own commitment). */
async function confirmed(account: string): Promise<GrantView> {
  for (let i = 0; i < 8; i++) {
    const r = await autopilot.confirmGrant().catch((e: unknown) => e);
    if (!(r instanceof Error)) break;
    if (!(r instanceof ApiError) || r.status !== 409 || i === 7) throw r;
    await new Promise((res) => setTimeout(res, 1500));
  }
  return loadGrant(account);
}

export function GrantSheet({ open, onOpenChange, onGranted, reason }: { open: boolean; onOpenChange: (o: boolean) => void; onGranted?: () => void; reason?: string }) {
  const account = useAccount();
  const grant = useGrant();
  const terms = useQuery({ queryKey: ["ap-terms"], queryFn: () => autopilot.terms(), enabled: open, staleTime: 300_000, retry: (n, e) => !(e instanceof ApiError && e.status === 503) && n < 1 });
  const qc = useQueryClient();
  const tx = useTx();
  const [days, setDays] = useState<Days>("7");
  const [cap, setCap] = useState("100");
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const g = grant.data;
  const active = g?.state === "active";
  const acct = useTradingAccount(open ? account.address : undefined);
  // The account holds four session slots; a grant takes a free or expired one, or renews its own key.
  const now = Math.floor(useNow(30_000) / 1000);
  const slots = acct.data?.sessions ?? [];
  const full = Boolean(terms.data) && slots.length > 0 && !slots.some((x) => x.key === terms.data!.sessionKey) && slots.every((x) => x.key !== NO_KEY && Number(x.expires) >= now);
  const capNum = Number(cap);
  const capError = cap.trim() === "" || !Number.isFinite(capNum) ? "Enter an amount" : capNum <= 0 ? "More than 0" : capNum > MAX_DAILY_CAP ? `At most ${usdc(MAX_DAILY_CAP)} USDC` : null;
  const busy = tx.busy || step !== null;

  const give = async () => {
    if (capError || !account.address) return;
    setError(null);
    const dailyCap = BigInt(Math.round(capNum * 1e6));
    const r = await tx.run(
      async () => {
        setStep("Recording the request");
        const { session } = await autopilot.requestGrant(dailyCap, Number(days));
        setStep(confirmNote(account.kind, true));
        return account.owner(ownerActions.grant(session.session as Address, session.expires, session.allowed, BigInt(session.dailyCap)));
      },
      { action: active ? "Renew Autopilot access" : "Give Autopilot access", done: active ? "Autopilot access renewed" : "Autopilot has access", pending: confirmNote(account.kind, true) },
    );
    if (!r) {
      setStep(null);
      return;
    }
    setStep("Confirming with Tredio");
    try {
      const view = await confirmed(account.address);
      qc.setQueryData(["ap-grant", account.address], view);
      void qc.invalidateQueries({ queryKey: ["account"] });
      onGranted?.();
    } catch (e) {
      setError(e instanceof ApiError ? `The grant is on chain, but Tredio could not confirm it yet: ${e.message}. It confirms on its own within a minute.` : "The grant is on chain; Tredio confirms it within a minute.");
    } finally {
      setStep(null);
    }
  };

  const revoke = async () => {
    if (!g?.sessionKey) return;
    setError(null);
    const r = await tx.run(() => account.owner(ownerActions.revoke(g.sessionKey as Address)), { action: "Revoke Autopilot access", done: "Autopilot access revoked", pending: confirmNote(account.kind, true) });
    if (r) await Promise.all([qc.invalidateQueries({ queryKey: ["ap-grant"] }), qc.invalidateQueries({ queryKey: ["account"] })]);
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={active ? "Autopilot access" : "Give Autopilot access"} description={reason ?? "Autopilot trades through a capped session key your account grants on chain."} testId="grant-sheet">
      <div className="flex flex-col gap-5">
        <Scope actions={terms.data?.actions} />
        {terms.error instanceof ApiError && terms.error.status === 503 ? <Note tone="warn">Autopilot is not running on this server right now, so access cannot be granted.</Note> : null}
        {grant.isLoading ? <Skeleton className="h-24 rounded-2xl" /> : null}
        {full ? (
          <div className="flex flex-col gap-2" data-testid="grant-slots-full">
            <Note tone="warn">Every session slot on your account is taken, so Autopilot&rsquo;s key has no room. Revoke a key you no longer use, then give access.</Note>
            <SessionsList compact />
          </div>
        ) : null}
        {g && g.state !== "none" ? <GrantState g={g} /> : null}
        <div className="flex flex-col gap-3">
          <Segmented label="How long" size="sm" value={days} onChange={setDays} options={DAYS.filter((d) => !terms.data || Number(d.value) <= terms.data.maxDays)} />
          <Field label="Daily USDC cap" inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value.replace(/[^0-9.]/g, ""))} suffix="USDC" error={capError} hint="The most Autopilot may move into positions per UTC day, checked by the Tredio program." data-testid="grant-cap" />
        </div>
        {error ? <ErrorNote message={error} /> : null}
        <TxStatus tx={tx} filledLabel="Granted" />
        {step ? (
          <p className="text-[12.5px] text-text-3" role="status">
            {step}…
          </p>
        ) : null}
        <div className="flex flex-col gap-2">
          <Button size="lg" block loading={busy} disabled={busy || Boolean(capError) || !terms.data || full} onClick={() => void give()} data-testid="grant-give">
            {active ? "Renew access" : "Give access"}
          </Button>
          {g?.sessionKey && (g.state === "active" || g.state === "expired") ? (
            <Button tone="ghost" block disabled={busy} onClick={() => void revoke()} data-testid="grant-revoke">
              Revoke access
            </Button>
          ) : null}
          <p className="text-center text-[12px] leading-4 text-text-3">{account.kind === "wallet" ? "Your wallet signs the grant on chain. Tredio pays the fee." : "Your passkey signs the grant on chain. Tredio pays the fee."}</p>
        </div>
      </div>
    </Sheet>
  );
}

function GrantState({ g }: { g: GrantView }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-2xl border border-line px-4 py-3" data-testid="grant-state" data-state={g.state}>
      <Row label="Access" value={grantLabel(g)} tone={g.state === "active" ? "up" : "down"} />
      {g.state === "active" ? <Row label="Ends in" value={countdown(g.validUntil)} /> : null}
      <Row label="Moved today" value={`${usdc(g.spentToday)} of ${usdc(g.dailyCap)} USDC`} />
    </div>
  );
}

/** What the grant allows and what it never allows. */
const ACTION_WORDS: Record<string, string> = { perpOrder: "perp requests", placeOrder: "Up/Down orders", cancelOrder: "cancels", redeem: "redeeming settled series", mintSets: "minting pairs", coinTrade: "coin trades", claim: "claims", seatTransfer: "seat moves" };

export function Scope({ compact, actions }: { compact?: boolean; actions?: string[] }) {
  return (
    <div className="@container">
      <div className={compact ? "grid gap-4 @lg:grid-cols-2" : "flex flex-col gap-4"}>
        <div className="flex flex-col gap-2">
          <p className="font-strong text-[12.5px] text-text-2">Autopilot can</p>
          <ul className="flex flex-col gap-2 text-[13.5px] leading-5 text-text">
            <Item ok>Open and close attention perps from your account, at up to {SESSION_MAX_LEVERAGE}x</Item>
            <Item ok>Only within the daily USDC cap you set, checked by the Tredio program</Item>
            {actions?.length ? <Item ok>The session holds only these actions on chain: {actions.map((a) => ACTION_WORDS[a] ?? a).join(", ")}</Item> : null}
          </ul>
        </div>
        <div className="flex flex-col gap-2">
          <p className="font-strong text-[12.5px] text-text-2">Autopilot can never</p>
          <ul className="flex flex-col gap-2 text-[13.5px] leading-5 text-text">
            <Item>Withdraw, transfer or send USDC anywhere</Item>
            <Item>Act after the access ends or once you revoke it</Item>
          </ul>
        </div>
      </div>
    </div>
  );
}

function Item({ ok, children }: { ok?: boolean; children: React.ReactNode }) {
  return (
    <li className="flex gap-2.5">
      <span className={`mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full ${ok ? "bg-up-soft text-up" : "bg-down-soft text-down"}`}>
        {ok ? <Check className="size-3" strokeWidth={3} aria-hidden /> : <X className="size-3" strokeWidth={3} aria-hidden />}
      </span>
      <span>{children}</span>
    </li>
  );
}

export const grantLabel = (g: GrantView | undefined) =>
  g?.state === "active" ? "Active" : g?.state === "expired" ? "Expired" : g?.state === "revoked" ? "Revoked" : "Not granted";
