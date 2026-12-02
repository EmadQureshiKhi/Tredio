"use client";
import { Bot } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, cn, Row } from "@/components/ui";
import { countdown, usdc } from "@/lib/format";
import { useGrant } from "../shared/data";
import { grantLabel, GrantSheet, Scope } from "./GrantSheet";

/** Autopilot's access to the account: its state on chain, what it allows, and the sheet to give, renew or revoke it. */
export function GrantCard({ compact, className }: { compact?: boolean; className?: string }) {
  const grant = useGrant();
  const [open, setOpen] = useState(false);
  const g = grant.data;
  const active = g?.state === "active";
  return (
    <Card className={cn("flex flex-col gap-4 p-5", className)} data-testid="grant-card" data-state={g?.state ?? "loading"}>
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-2.5">
          <Bot className="size-[18px] text-primary" aria-hidden />
          <h2 className="font-strong text-[15px] text-text">Autopilot access</h2>
        </span>
        <Badge tone={active ? "up" : g?.state === "expired" || g?.state === "revoked" ? "warn" : "neutral"}>{grantLabel(g)}</Badge>
      </div>
      {active && g ? (
        <div className="flex flex-col gap-1.5">
          <Row label="Ends in" value={countdown(g.validUntil)} />
          <Row label="Moved today" value={`${usdc(g.spentToday)} of ${usdc(g.dailyCap)} USDC`} />
        </div>
      ) : (
        <Scope compact={compact} />
      )}
      <Button tone={active ? "secondary" : "primary"} block onClick={() => setOpen(true)} data-testid="grant-open">
        {active ? "Manage access" : g?.state === "expired" || g?.state === "revoked" ? "Give access again" : "Give access"}
      </Button>
      <GrantSheet open={open} onOpenChange={setOpen} onGranted={() => setOpen(false)} />
    </Card>
  );
}
