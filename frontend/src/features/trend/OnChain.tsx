"use client";
import { pdas } from "@tredio/sdk/browser";
import { useQuery } from "@tanstack/react-query";
import { Card, CardHeader, ExplorerLink } from "@/components/ui";
import type { Trend } from "@/lib/api";
import { DEPLOYMENT, EXPLORER_NAME, explorerAddress, IS_DEVNET } from "@/lib/config";
import { shortAddress } from "@/lib/format";
import { useCurve, useSeries } from "./data";
import { orderSeries } from "./OutcomeTicket";

/**
 * Where this trend lives on Solana: the program, the registry that records its index, the trend's
 * own account, its current series with the Up and Down mints and the order book, its perp market,
 * its coin, and the vault every USDC sits in. Each links to the explorer on this cluster.
 */

interface Item {
  label: string;
  note: string;
  account: string;
}

export default function OnChain({ trend }: { trend: Trend }) {
  const series = useSeries(trend.number);
  const curve = useCurve(trend.number);
  const accounts = useQuery({ queryKey: ["trend-pdas", trend.number], staleTime: Infinity, queryFn: async () => ({ trend: await pdas.trend(trend.number), perp: await pdas.perpMarket(trend.number) }) });
  const current = orderSeries(series.data ?? [])[0];

  const items: Item[] = [
    { label: "Tredio program", note: "Accounts, sessions, series, the book, perps and coins in one program", account: DEPLOYMENT.programs.tredio },
    { label: "Attention index", note: `Registry, written only by reports ${DEPLOYMENT.oracle.threshold} of ${DEPLOYMENT.oracle.signers.length} oracle signers signed`, account: DEPLOYMENT.accounts.registry },
    ...(accounts.data ? [{ label: "This trend", note: `Trend #${trend.number}: its identifier, surfacer and review hashes`, account: accounts.data.trend }] : []),
    ...(current ? [{ label: `Series ${current.id}`, note: "Its opening index, expiry, supply and outcome", account: current.address }] : []),
    ...(current?.market ? [{ label: "Order book", note: `Up and Down of series ${current.id} against USDC`, account: current.market }] : []),
    ...(current ? [{ label: "Up token", note: "SPL mint: each pays 1 USDC if attention closes above the opening", account: current.upMint }] : []),
    ...(current ? [{ label: "Down token", note: "SPL mint: each pays 1 USDC otherwise", account: current.downMint }] : []),
    ...(accounts.data ? [{ label: "Attention perps", note: "This trend's funding and open interest", account: accounts.data.perp }] : []),
    ...(curve.data ? [{ label: "Trend coin", note: "This trend's coin (SPL mint)", account: curve.data.data.mint }] : []),
    { label: "USDC vault", note: IS_DEVNET ? "Holds every account's test USDC; settles every market" : "Holds every account's USDC; settles every market", account: DEPLOYMENT.accounts.vault },
  ];

  return (
    <Card data-testid="trend-onchain">
      <CardHeader title="On Solana" subtitle={`Every program account, open on the ${EXPLORER_NAME}`} />
      <ul className="mt-2 divide-y divide-line px-5 pb-2">
        {items.map((it) => (
          <li key={`${it.label}-${it.account}`} className="flex items-center gap-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="font-strong text-[13.5px] text-text [overflow-wrap:anywhere]">{it.label}</p>
              <p className="text-[12px] leading-[17px] text-text-3">{it.note}</p>
            </div>
            <ExplorerLink href={explorerAddress(it.account)} className="num shrink-0 font-mono text-[12.5px] text-text-2" testId="onchain-link">
              {shortAddress(it.account)}
            </ExplorerLink>
          </li>
        ))}
      </ul>
    </Card>
  );
}
