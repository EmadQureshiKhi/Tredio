"use client";
import { cn } from "@/components/ui";
import { AccountTag } from "@/components/ui/AccountTag";
import { tokenAmount } from "@/lib/format";
import type { Side } from "@/lib/trade/math";
import type { Book, BookOrder } from "@/lib/trade/reads";
import { useBookLabels } from "./data";

/**
 * The top of one side's book: asks above, bids below, each price with its size and who rests
 * there when it is the team's own account (the house market maker, the demo traders). Prices
 * inside the session band are marked: only those can fill a session order.
 */

const ROWS = 4;

interface LevelRow {
  tick: number;
  size: bigint;
  owners: string[];
}

function rows(orders: readonly BookOrder[]): LevelRow[] {
  const out: LevelRow[] = [];
  for (const o of orders) {
    const last = out[out.length - 1];
    if (last && last.tick === o.tick) {
      last.size += o.size;
      last.owners.push(o.owner);
    } else if (out.length < ROWS) out.push({ tick: o.tick, size: o.size, owners: [o.owner] });
    else break;
  }
  return out;
}

export function DepthLadder({ book, side, fairTick, band }: { book: Book; side: Side; fairTick: number; band: { low: number; high: number } }) {
  const asks = rows(book.orders[side].asks);
  const bids = rows(book.orders[side].bids);
  const labels = useBookLabels([...asks, ...bids].flatMap((r) => r.owners));
  const max = [...asks, ...bids].reduce((m, r) => (r.size > m ? r.size : m), 1n);
  const label = (r: LevelRow) => {
    const l = r.owners.map((o) => labels.data?.get(o) ?? 0).find((x) => x !== 0);
    return l ?? 0;
  };
  const row = (r: LevelRow, kind: "ask" | "bid") => {
    const inBand = r.tick >= band.low && r.tick <= band.high;
    return (
      <li key={`${kind}-${r.tick}`} className="relative grid h-7 grid-cols-[52px_minmax(0,1fr)_auto] items-center gap-2 px-2.5 text-[12px]">
        <span aria-hidden className={cn("absolute inset-y-0.5 right-0 rounded-md", kind === "ask" ? "bg-down-soft" : "bg-up-soft")} style={{ width: `${Math.max(4, Number((r.size * 100n) / max))}%` }} />
        <span className={cn("num relative font-strong", kind === "ask" ? "text-down" : "text-up", !inBand && "opacity-50")}>{(r.tick / 10).toFixed(1)}c</span>
        <span className="relative min-w-0">
          <AccountTag label={label(r)} size="xs" />
        </span>
        <span className="num relative text-text-2">{tokenAmount(r.size, 6)}</span>
      </li>
    );
  };
  if (asks.length === 0 && bids.length === 0) return <p className="rounded-xl bg-surface-2 px-3.5 py-2.5 text-[12.5px] text-text-3">The {side === "up" ? "Up" : "Down"} book is empty right now.</p>;
  return (
    <div className="rounded-xl border border-line py-1.5" data-testid={`depth-${side}`}>
      <ul className="flex flex-col">{[...asks].reverse().map((r) => row(r, "ask"))}</ul>
      <div className="my-1 flex items-center justify-between border-y border-line px-2.5 py-1 text-[11.5px] text-text-3">
        <span>
          Implied <span className="num text-text-2">{(fairTick / 10).toFixed(1)}c</span>
        </span>
        <span>
          Session band <span className="num text-text-2">{(band.low / 10).toFixed(1)}c</span> to <span className="num text-text-2">{(band.high / 10).toFixed(1)}c</span>
        </span>
      </div>
      <ul className="flex flex-col">{bids.map((r) => row(r, "bid"))}</ul>
    </div>
  );
}
