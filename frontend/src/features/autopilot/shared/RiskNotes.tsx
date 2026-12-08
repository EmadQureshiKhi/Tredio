import { AlertTriangle, Coins, History, Zap } from "lucide-react";
import { cn } from "@/components/ui";
import { IS_DEVNET } from "@/lib/config";

// #mainnet: this file names the cluster (devnet or mainnet); MAINNET.md lists what changes.

/**
 * The plain risks of automated leveraged trading, said before anything runs. With a leverage the
 * liquidation distance is worked out for that rule.
 */
export function RiskNotes({ leverage, maintenanceMargin = 0, columns, className }: { leverage?: number; maintenanceMargin?: number; columns?: boolean; className?: string }) {
  const lev = leverage && Number.isFinite(leverage) && leverage >= 1 ? leverage : null;
  const liq = lev ? Math.max(0, (1 / lev - maintenanceMargin) * 100) : null;
  const items = [
    {
      icon: Zap,
      title: "Leverage cuts both ways",
      body: lev
        ? `At ${fmt(lev)}x, an index move of about ${fmt(liq!)}% against the position liquidates it and loses its margin; fees and funding bring that point closer.`
        : "Leverage multiplies gains and losses. A large enough move against a position liquidates it and loses its margin.",
    },
    {
      icon: History,
      title: "Past attention does not predict the next move",
      body: "A backtest shows what the rule would have done over a window of history, not what it will do next. A perp fills at the next attention report, which can move several points from the index the rule saw.",
    },
    {
      icon: Coins,
      title: "Trading fees and funding apply",
      body: "Every perp pays an opening and closing fee, and open positions pay or receive funding. Both come out of the result.",
    },
    {
      icon: AlertTriangle,
      title: "It acts on its own",
      body: `While a rule runs, Autopilot opens and closes positions without asking. Pause it to open nothing new, or stop it to close everything.${IS_DEVNET ? " This is Solana devnet: test USDC only." : ""}`,
    },
  ];
  return (
    <ul className={cn(columns ? "grid gap-x-8 gap-y-5 md:grid-cols-2" : "flex flex-col gap-3.5", className)} data-testid="risk-notes">
      {items.map(({ icon: Icon, title, body }) => (
        <li key={title} className={cn("flex gap-3", columns && "rounded-2xl border border-line bg-surface-2/60 p-4")}>
          <Icon className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
          <div className="min-w-0">
            <p className="font-strong text-[13.5px] leading-5 text-text">{title}</p>
            <p className="mt-0.5 text-[13px] leading-5 text-text-2">{body}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v >= 10 ? v.toFixed(0) : v.toFixed(1));
