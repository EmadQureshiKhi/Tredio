"use client";
import Link from "next/link";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { Badge, Button, TxStatus } from "@/components/ui";
import { confirmNote } from "@/features/trend/ticket";
import { useAccount } from "@/lib/account/AccountProvider";
import { cents, tokenAmount, usdc } from "@/lib/format";
import { cancelOrder, collectSeat } from "@/lib/trade/builders";
import type { SeriesView } from "@/lib/trade/reads";
import { useTx } from "@/lib/trade/useTx";
import { trendName } from "@/lib/trends";
import { type OpenOrder, useRefreshPortfolio } from "./hooks";
import { SectionCard, windowShort } from "./parts";

/**
 * Resting book orders of the account (read from each open series' book), each cancellable without
 * a prompt, and what the books hold for it from fills, to collect.
 */
export function OrdersSection({ orders, seats, total }: { orders: OpenOrder[]; seats: Array<{ series: SeriesView; usdc: bigint; up: bigint; down: bigint }>; total: number }) {
  const account = useAccount();
  const refresh = useRefreshPortfolio();
  const cancel = useTx();
  const collect = useTx();
  const [busy, setBusy] = useState<string | null>(null);
  if (orders.length === 0 && seats.length === 0) return null;
  const nameOf = (o: { trendInfo?: OpenOrder["trendInfo"]; series: SeriesView }) => (o.trendInfo ? trendName(o.trendInfo) : `Trend #${o.series.trendNumber}`);
  return (
    <SectionCard id="orders-title" testId="orders-section" title="On the book" count={orders.length} subtitle="Your resting orders and the proceeds of filled ones. Cancelling returns what an order locked." total={usdc(total)} totalLabel="USDC on the book">
      <ul className="divide-y divide-line border-t border-line">
        {orders.map((o) => {
          const id = `${o.series.id}-${o.side}-${o.dir}-${o.seq}`;
          return (
            <li key={id} className="flex items-center justify-between gap-3 px-4 py-3 text-[13px] sm:px-6" data-testid="order-row">
              <span className="min-w-0">
                <span className="flex items-center gap-1.5">
                  <Link href={o.trendInfo ? `/t/${encodeURIComponent(o.trendInfo.identifier)}` : "/"} className="truncate font-strong text-text underline-offset-4 hover:underline">
                    {nameOf(o)}
                  </Link>
                  <Badge tone="primary">{windowShort(o.series.window)}</Badge>
                </span>
                <span className="num block truncate text-text-2">
                  <span className={o.dir === "buy" ? "text-up" : "text-down"}>{o.dir === "buy" ? "Buy" : "Sell"}</span> {tokenAmount(o.size, 6)} {o.side === "up" ? "Up" : "Down"} at {cents(o.tick / 1000)}
                </span>
              </span>
              <Button
                size="sm"
                tone="ghost"
                className="shrink-0"
                icon={<Trash2 className="size-3.5" aria-hidden />}
                loading={cancel.busy && busy === id}
                disabled={cancel.busy}
                onClick={async () => {
                  setBusy(id);
                  if (await cancel.run(() => account.trade(cancelOrder(o.series, o)), { action: "Cancel order", done: "Order cancelled", pending: confirmNote(account.kind, false) })) refresh();
                  setBusy(null);
                }}
                data-testid="cancel-order"
              >
                Cancel
              </Button>
            </li>
          );
        })}
        {seats.map((x) => {
          const id = `seat-${x.series.id}`;
          const parts = [x.usdc > 0n ? `${usdc(Number(x.usdc) / 1e6)} USDC` : null, x.up > 0n ? `${tokenAmount(x.up, 6)} Up` : null, x.down > 0n ? `${tokenAmount(x.down, 6)} Down` : null].filter(Boolean);
          return (
            <li key={id} className="flex items-center justify-between gap-3 px-4 py-3 text-[13px] sm:px-6">
              <span className="min-w-0">
                <span className="block truncate font-strong text-text">Filled on {nameOf({ series: x.series })}</span>
                <span className="num block truncate text-text-2">{parts.join(" · ")}</span>
              </span>
              <Button
                size="sm"
                tone="secondary"
                className="shrink-0"
                loading={collect.busy && busy === id}
                disabled={collect.busy}
                onClick={async () => {
                  setBusy(id);
                  if (await collect.run(() => account.trade(collectSeat(x.series)), { action: "Collect", done: "Collected from the book", pending: confirmNote(account.kind, false) })) refresh();
                  setBusy(null);
                }}
              >
                Collect
              </Button>
            </li>
          );
        })}
      </ul>
      <TxStatus tx={cancel.stage !== "idle" ? cancel : collect} filledLabel="Done" className="mx-4 mb-4 sm:mx-6" />
    </SectionCard>
  );
}
