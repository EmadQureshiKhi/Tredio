"use client";
import type { Address } from "@solana/kit";
import { useQueryClient } from "@tanstack/react-query";
import { Badge, Button, Skeleton, TxStatus } from "@/components/ui";
import { useAccount } from "@/lib/account/AccountProvider";
import { ownerActions } from "@/lib/account/owner";
import { ACTIONS } from "@/lib/account/session-key";
import { confirmNote } from "@/features/trend/ticket";
import { countdown, shortAddress, usdc } from "@/lib/format";
import { useTradingAccount } from "@/lib/hooks/queries";
import { sessionsOf } from "@/lib/trade/reads";
import { useTx } from "@/lib/trade/useTx";
import { useState } from "react";
import { useNow } from "@/features/portfolio/parts";
import { useGrant } from "@/features/autopilot/shared/data";

/** The session's allowed actions in a few words. */
function scopeOf(allowed: number): string {
  const all = Object.values(ACTIONS).every((bit) => allowed & (1 << bit));
  if (all) return "Every trade";
  const names: Array<[number, string]> = [
    [ACTIONS.PLACE_ORDER, "orders"],
    [ACTIONS.MINT_SETS, "pairs"],
    [ACTIONS.PERP_ORDER, "perps"],
    [ACTIONS.COIN_TRADE, "coins"],
  ];
  const on = names.filter(([bit]) => allowed & (1 << bit)).map(([, n]) => n);
  return on.length ? on.join(", ") : "Nothing";
}

/**
 * Every session the trading account holds on chain (four slots): this device's, other devices',
 * Autopilot's. Each shows its expiry and its daily USDC cap with what it moved today; revoking one
 * is an owner request the wallet or passkey signs.
 */
export function SessionsList({ compact = false }: { compact?: boolean }) {
  const account = useAccount();
  const me = account.session;
  const qc = useQueryClient();
  const acct = useTradingAccount(me?.address);
  const tx = useTx();
  const grant = useGrant();
  const autopilotKey = grant.data?.sessionKey ?? null;
  const [revoking, setRevoking] = useState<string | null>(null);
  const now = useNow(30_000) / 1000;
  if (!me) return null;
  if (acct.isLoading) return <Skeleton className="h-14 w-full rounded-2xl" />;
  const today = Math.floor(now / 86_400);
  // This device's session first, then the rest by when they end.
  const list = acct.data ? sessionsOf(acct.data).filter((s) => s.expires > now).sort((a, b) => Number(b.key === me.sessionKey) - Number(a.key === me.sessionKey) || a.expires - b.expires) : [];
  const revoke = async (key: string) => {
    setRevoking(key);
    const own = key === me.sessionKey;
    const r = await tx.run(() => account.owner(ownerActions.revoke(key as Address)), { action: "Revoke session", done: own ? "This device's session revoked" : "Session revoked", pending: confirmNote(account.kind, true) });
    if (r) void qc.invalidateQueries({ queryKey: ["account"] });
    setRevoking(null);
  };
  return (
    <div className="flex w-full flex-col gap-2">
      <ul className="flex w-full flex-col gap-2" data-testid="sessions">
        {list.map((s) => {
          const mine = s.key === me.sessionKey;
          const spent = s.day === today ? s.spent : 0n;
          return (
            <li key={s.key} className="flex items-center justify-between gap-3 rounded-xl border border-line px-3 py-2" data-testid="session-row" data-mine={mine || undefined}>
              <span className="min-w-0">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-strong text-[13px] text-text">{mine ? "This device" : s.key === autopilotKey ? "Autopilot" : "Another key"}</span>
                  {mine ? <Badge tone="primary" className="h-5 px-2 text-[10.5px]">Active here</Badge> : null}
                </span>
                <span className="num block truncate text-[11.5px] leading-4 text-text-3">
                  {shortAddress(s.key)} · ends in {countdown(s.expires)}
                </span>
                {compact ? null : (
                  <span className="num block truncate text-[11.5px] leading-4 text-text-3">
                    {scopeOf(s.allowed)} · {usdc(Number(spent) / 1e6)} of {usdc(Number(s.dailyCap) / 1e6)} USDC today
                  </span>
                )}
              </span>
              <Button size="sm" tone="ghost" className="-my-1 shrink-0" loading={tx.busy && revoking === s.key} disabled={tx.busy} onClick={() => void revoke(s.key)} data-testid="revoke-session">
                Revoke
              </Button>
            </li>
          );
        })}
        {list.length === 0 ? <li className="rounded-xl border border-line px-3 py-2.5 text-[13px] text-text-3">No active sessions.</li> : null}
      </ul>
      <TxStatus tx={tx} filledLabel="Revoked" className="w-full" />
    </div>
  );
}
