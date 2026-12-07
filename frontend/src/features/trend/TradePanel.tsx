"use client";
import { useEffect, useRef, useState } from "react";
import { AnimateHeight, ButtonLink, Card, cn, Segmented } from "@/components/ui";
import type { Trend } from "@/lib/api";
import CoinTicket from "./CoinTicket";
import OutcomeTicket from "./OutcomeTicket";
import PerpTicket from "./PerpTicket";
import { Note } from "./ticket";

type Tab = "outcome" | "perp" | "coin";

const BLURB: Record<Tab, string> = {
  outcome: "Up or down on attention by a deadline. Each token pays 1\u00a0USDC if you are right.",
  perp: "Long or short the index itself, up to 3x, filled at the next oracle report.",
  coin: "This trend's coin: a bonding curve that graduates into its own pool.",
};

/** Where the trend page sticks the panel on wide screens (TrendView's lg:top-[88px]), and the gap kept under it. */
const STICKY_TOP = 88;
const BOTTOM_GAP = 24;

/**
 * On wide screens the panel sticks under the header, capped to the window; before it sticks it
 * starts lower down the page, so it fits the space left below where it starts. Its end, with the
 * submit button, is then never below the fold.
 */
function useFitToWindow() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const wide = window.matchMedia("(min-width: 1024px)");
    let frame = 0;
    const fit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        el.style.maxHeight = wide.matches ? `${Math.max(320, window.innerHeight - Math.max(el.getBoundingClientRect().top, STICKY_TOP) - BOTTOM_GAP)}px` : "";
      });
    };
    fit();
    window.addEventListener("scroll", fit, { passive: true });
    window.addEventListener("resize", fit);
    wide.addEventListener("change", fit);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", fit);
      window.removeEventListener("resize", fit);
      wide.removeEventListener("change", fit);
    };
  }, []);
  return ref;
}

/** Every way to trade a trend, one ticket at a time. */
export default function TradePanel({ trend, className }: { trend: Trend; className?: string }) {
  const [tab, setTab] = useState<Tab>("outcome");
  const options = [
    { value: "outcome" as const, label: "Up/Down" },
    { value: "perp" as const, label: "Perp" },
    { value: "coin" as const, label: "Coin" },
  ];
  const current = tab;
  const panel = useFitToWindow();
  return (
    <Card ref={panel} className={cn("flex flex-col gap-4 p-4 sm:p-5", className)} data-testid="trade-panel">
      <div>
        <Segmented label="How to trade" value={current} onChange={setTab} options={options} />
        <p className="mt-2.5 text-pretty text-[12.5px] leading-[18px] text-text-3">{BLURB[current]}</p>
      </div>
      {/* A panel taller than the window scrolls inside, under its fixed tabs, so its end stays reachable. */}
      <div className="-mx-4 -mb-4 -mt-1 min-h-0 overflow-y-auto overscroll-contain rounded-b-[var(--radius-card)] px-4 pb-4 pt-1 sm:-mx-5 sm:-mb-5 sm:px-5 sm:pb-5" data-testid="trade-panel-body">
        {/*
          Switching tickets: the old one goes at once and the new one fades in (CSS, from its starting
          style) as the panel eases to its height. Nothing waits on the old ticket's exit, which a
          ticket re-rendering mid-animation (live prices) could otherwise hold open, leaving the panel blank.
        */}
        <AnimateHeight>
          <div key={current} className="transition-opacity duration-150 ease-out starting:opacity-0" data-testid="trade-ticket" data-ticket={current}>
            {trend.status === "retired" && current !== "coin" ? (
              <Retired trend={trend} kind={current} />
            ) : current === "outcome" ? (
              <OutcomeTicket trend={trend} />
            ) : current === "perp" ? (
              <PerpTicket trend={trend} />
            ) : (
              <CoinTicket trend={trend} />
            )}
          </div>
        </AnimateHeight>
      </div>
    </Card>
  );
}

/**
 * A retired listing takes no orders (the program needs a live, fresh index for every order and perp
 * request): its series settle at the final reading when they close, its perps settled at it, and what
 * someone held is in their portfolio. A coin can still be sold, so the Coin tab keeps its ticket.
 */
function Retired({ trend, kind }: { trend: Trend; kind: "outcome" | "perp" }) {
  const final = trend.index.toFixed(2);
  return (
    <div className="flex flex-col gap-3" data-testid="retired-ticket">
      <Note>
        {kind === "outcome"
          ? `Trading stopped when this listing retired at ${final}. Its Up/Down series settle at that final reading when they close; tokens you hold redeem from your portfolio.`
          : `This listing retired at ${final}, and its perps settled at that final index with no fee; positions you held are in your portfolio.`}
      </Note>
      <ButtonLink href="/portfolio" size="sm" tone="secondary" className="self-start">
        Open your portfolio
      </ButtonLink>
    </div>
  );
}
