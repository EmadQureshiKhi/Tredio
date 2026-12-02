"use client";
import Link from "next/link";
import { AnimatePresence, m } from "framer-motion";
import { listItem } from "@/components/ui";
import { ShareMenu } from "@/features/share/ShareActions";
import { pnlSharePath } from "@/features/share/share";
import { PositionRow } from "@/features/trend/PerpTicket";
import { usdc } from "@/lib/format";
import { trendName } from "@/lib/trends";
import type { PerpHolding } from "./hooks";
import { toUsdc } from "./math";
import { SectionCard, signedUsdc } from "./parts";

/**
 * Attention perps, one block per request or position: live PnL at the index now (funding
 * included), its liquidation index, and close or add margin. Requests and closes fill at the next
 * oracle report, so a row shows "Opening" or "Closing" until the keeper fills it.
 */
export function PerpSection({ positions, total }: { positions: PerpHolding[]; total: number }) {
  if (positions.length === 0) return null;
  return (
    <SectionCard id="perps-title" testId="perp-section" title="Attention perps" count={positions.length} subtitle="Long or short a trend's attention index, isolated margin up to 3x, filled at the next report." total={usdc(total)} totalLabel="Equity">
      <ul className="relative flex flex-col gap-3 border-t border-line px-4 py-4 sm:px-6">
        <AnimatePresence initial={false} mode="popLayout">
          {positions.map((p) => {
            const name = p.trendInfo ? trendName(p.trendInfo) : `Trend #${p.trendNumber}`;
            const pnl = toUsdc(p.equity - p.margin);
            const notional = (Number(p.qty) / 1e18) * p.index;
            return (
              <m.li key={p.address} {...listItem} className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3">
                  <Link href={p.trendInfo ? `/t/${encodeURIComponent(p.trendInfo.identifier)}` : "/"} className="truncate font-strong text-[14.5px] text-text underline-offset-4 hover:underline">
                    {name}
                  </Link>
                  {p.state === "open" ? (
                    <ShareMenu
                      text={`${p.isLong ? "Long" : "Short"} ${name} attention on Tredio: ${signedUsdc(pnl)} USDC so far.`}
                      path={pnlSharePath({ kind: "attention", market: name, side: p.isLong ? "long" : "short", pnl, roi: p.margin > 0n ? (pnl / toUsdc(p.margin)) * 100 : null, entry: Number(p.entryIndex) / 1e6, exit: p.index, leverage: p.margin > 0n ? Math.round((notional / toUsdc(p.margin)) * 10) / 10 : null, tx: null, account: null, identifier: p.trendInfo?.identifier ?? "" })}
                    />
                  ) : null}
                </div>
                <PositionRow as="div" p={p} index={p.index} market={p.market} retired={p.trendInfo?.status === "retired"} />
              </m.li>
            );
          })}
        </AnimatePresence>
      </ul>
    </SectionCard>
  );
}
