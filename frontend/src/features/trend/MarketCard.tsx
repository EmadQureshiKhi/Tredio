"use client";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Card, CardHeader, Delta, Segmented } from "@/components/ui";
import { CompareChart } from "@/components/ui/CompareChart";
import { type TrendDetail, trends } from "@/lib/api";
import { compact, pct, price } from "@/lib/format";
import { changeSince, compareSentence, rebased, sharedStart } from "./market";

type Range = "24h" | "7d";

/**
 * Attention next to price: when a trend matches a market on Phoenix (perpetuals on Solana mainnet),
 * its price, funding and open interest, and both series on one percent axis. Read only: Tredio
 * shows Phoenix's public prices and never trades there. Nothing renders for a trend with no market.
 */
export default function MarketCard({ detail }: { detail: TrendDetail }) {
  const { identifier, updatedAt, index } = detail.trend;
  const q = useQuery({ queryKey: ["market", identifier], queryFn: () => trends.market(identifier), refetchInterval: 30_000, staleTime: 25_000, retry: 1 });
  const m = q.data?.market ?? null;
  const [range, setRange] = useState<Range>("7d");

  const view = useMemo(() => {
    if (!m) return null;
    const attention = [...detail.index];
    if (!attention.length || updatedAt > attention[attention.length - 1]!.t) attention.push({ t: updatedAt, v: index });
    const prices = m.candles.map((c) => ({ t: c.t, v: c.c }));
    if (!prices.length || m.at > prices[prices.length - 1]!.t) prices.push({ t: m.at, v: m.markPrice });
    // One window for both, ending at the newer of the two readings, so the chart never depends on the render clock.
    const end = Math.max(attention[attention.length - 1]!.t, prices[prices.length - 1]!.t);
    const windowStart = end - (range === "24h" ? 86_400 : 7 * 86_400);
    // Both lines start together: at the window's start, or where the younger one begins.
    const since = sharedStart(windowStart, attention, prices);
    const younger = since > windowStart + 3_600;
    return {
      span: younger ? ("listed" as const) : range,
      attention: rebased(attention, since),
      price: rebased(prices, since),
      attentionChange: changeSince(attention, since),
      // Phoenix's own 24-hour change when the window is a full day; the candles otherwise.
      priceChange: range === "24h" && !younger && m.change24h !== null ? m.change24h * 100 : changeSince(prices, since),
    };
  }, [m, detail.index, updatedAt, index, range]);

  if (!m || !view) return null;
  const sentence = compareSentence(view.span, view.attentionChange, view.priceChange, m.symbol);
  const stats: Array<[string, ReactNode]> = [
    ["Mark price", <span key="p" className="num">${price(m.markPrice)}</span>],
    ["24h", <Delta key="d" value={m.change24h === null ? null : m.change24h * 100} />],
    ["Funding, 8h", <span key="f" className="num">{pct(m.fundingRate8h, 4)}</span>],
    ["Open interest", <span key="o" className="num">${compact(m.openInterestUsd)}</span>],
    ["24h volume", <span key="v" className="num">${compact(m.volume24hUsd)}</span>],
  ];
  return (
    <Card data-testid="market-card" data-symbol={m.symbol}>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            {m.logo ? (
              // eslint-disable-next-line @next/next/no-img-element -- a market logo from Phoenix's CDN, as its API names it
              <img src={m.logo} alt="" className="size-5 shrink-0 rounded-full" />
            ) : null}
            Attention and price
          </span>
        }
        subtitle={
          <>
            {m.name} ({m.symbol}) perpetual on Phoenix, Solana mainnet. Read only: Tredio shows its price and never trades there.
          </>
        }
        action={<Segmented label="Comparison range" size="sm" value={range} onChange={setRange} options={[{ value: "24h", label: "24H" }, { value: "7d", label: "7D" }]} />}
      />
      <dl className="mx-5 mt-4 grid grid-cols-2 gap-x-4 gap-y-3 rounded-2xl border border-line px-4 py-3 sm:grid-cols-5">
        {stats.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-[12px] text-text-3">{label}</dt>
            <dd className="mt-0.5 truncate text-[14px] text-text">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 px-5 text-[13px] text-text-2">
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-primary" aria-hidden />
          Attention <Delta value={view.attentionChange} />
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-text-2" aria-hidden />
          {m.symbol} price <Delta value={view.priceChange} />
        </span>
      </div>
      <div className="px-2 pb-1 pt-1 sm:px-3">
        {view.attention.length >= 2 && view.price.length >= 2 ? (
          <CompareChart first={view.attention} second={view.price} height={180} label={sentence ?? `Attention and the ${m.symbol} price`} />
        ) : (
          <div className="flex h-[180px] items-center justify-center text-[13px] text-text-3">The comparison fills in as readings arrive.</div>
        )}
      </div>
      <div className="flex flex-col gap-2 border-t border-line px-5 py-4 text-[13px] leading-5 text-text-2">
        {sentence ? <p className="text-text" data-testid="market-sentence">{sentence}</p> : null}
        <p>An attention perp here moves with attention alone, so it can sit beside a position on the price itself, which trades on Phoenix.</p>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-text-3">
          <span>{m.linkedBy === "admin" ? "Linked to this market by Tredio." : `Matched by its ticker, ${m.symbol}.`} Prices from Phoenix&rsquo;s public API.</span>
          <a href={m.site} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-text-2 transition-colors hover:text-text">
            Phoenix <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </p>
      </div>
    </Card>
  );
}
