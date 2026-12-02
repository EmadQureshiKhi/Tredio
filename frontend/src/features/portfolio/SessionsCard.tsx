"use client";
import { SessionsList } from "@/features/settings/SessionsList";
import { SectionCard } from "./parts";

/** The account's trading sessions on chain, with revoke: the same list as in Settings. */
export function SessionsCard() {
  return (
    <SectionCard id="sessions-title" testId="sessions-card" title="Sessions" subtitle="Keys this account trusts to trade without a prompt, each capped on chain by an expiry and a daily USDC limit. None can withdraw.">
      <div className="border-t border-line px-4 py-4 sm:px-6">
        <SessionsList />
      </div>
    </SectionCard>
  );
}
