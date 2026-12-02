"use client";
import Link from "next/link";
import { Badge, ButtonLink } from "@/components/ui";
import { COIN_DECIMALS } from "@/lib/config";
import { usdc } from "@/lib/format";
import { trendName } from "@/lib/trends";
import type { CoinHolding } from "./hooks";
import { coinPrice, Figure, SectionCard, tokens } from "./parts";

/** Trend coins held, valued at the curve's (or the pool's) spot price; trading them is on the trend's page. */
export function CoinSection({ coins, total }: { coins: CoinHolding[]; total: number }) {
  if (coins.length === 0) return null;
  return (
    <SectionCard id="coins-title" testId="coin-section" title="Trend coins" count={coins.length} subtitle="Each trend's coin on its bonding curve, or in its own pool once it graduated." total={usdc(total)}>
      <ul className="divide-y divide-line border-t border-line">
        {coins.map((c) => (
          <CoinRow key={c.mint} c={c} />
        ))}
      </ul>
    </SectionCard>
  );
}

function CoinRow({ c }: { c: CoinHolding }) {
  const name = c.trendInfo ? trendName(c.trendInfo) : `Trend #${c.trendNumber}`;
  const href = c.trendInfo ? `/t/${encodeURIComponent(c.trendInfo.identifier)}` : "/";
  return (
    <li className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6" data-testid="coin-row">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <Link href={href} className="truncate font-strong text-[15px] text-text underline-offset-4 hover:underline">
            {name} coin
          </Link>
          {c.stage === "pool" ? <Badge tone="primary">In its pool</Badge> : c.stage === "graduating" ? <Badge tone="warn">Graduating</Badge> : null}
        </div>
      </div>
      <div className="grid grid-cols-3 gap-4 sm:flex sm:items-center sm:gap-6">
        <Figure label="Coins">{tokens(c.balance, COIN_DECIMALS)}</Figure>
        <Figure label="Price">{coinPrice(c.spot > 0 ? c.spot : null)}</Figure>
        <Figure label="Value">{c.value === null ? "-" : usdc(c.value)}</Figure>
        <ButtonLink href={href} tone="secondary" size="sm" className="col-span-3 sm:col-span-1">
          Trade
        </ButtonLink>
      </div>
    </li>
  );
}
