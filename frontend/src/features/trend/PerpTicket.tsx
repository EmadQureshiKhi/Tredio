"use client";
import { useQueryClient } from "@tanstack/react-query";
import { equity as perpEquity, rate, type tredio } from "@tredio/sdk/browser";
import { AlertTriangle, Hourglass } from "lucide-react";
import { useState } from "react";
import { Badge, Button, cn, Num, Row, Segmented, Skeleton, TxStatus } from "@/components/ui";
import { portfolioKey } from "@/features/portfolio/keys";
import { useAccount } from "@/lib/account/AccountProvider";
import type { Trend } from "@/lib/api";
import { countdown, points, tokenAmount, usdc } from "@/lib/format";
import { useTradingAccount, useTrends, useUsdcBalance } from "@/lib/hooks/queries";
import { addMargin, requestClose, requestOpen } from "@/lib/trade/builders";
import { acceptableIndex, liquidationIndex, openTerms, parseAmount, PERP, perpOpensPaused, roomOnSide } from "@/lib/trade/math";
import type { PerpView } from "@/lib/trade/reads";
import { useTx } from "@/lib/trade/useTx";
import { indexState, usePerpMarket, usePerps, usePool, useProgramConfig, useTrendAccount } from "./data";
import { AmountField, confirmNote, Note, Section, SubmitButton, useNow } from "./ticket";

/**
 * Attention perps: a long or short on the index itself, up to 3x, isolated margin. Nobody trades
 * against a value already known: a request records the order and escrows the margin, and the
 * keeper fills it at the next oracle report (or refunds it if none comes within three minutes, or
 * the index passes the trader's limit). Closing works the same way. Requests, closes and margin
 * top-ups go out from the trading session without a prompt.
 */

const DECIMALS = 6;
const SLIPPAGE_PCT = 5;
const LEVERAGES = ["1", "2", "3"] as const;

const money = (raw: bigint) => usdc(Number(raw) / 1e6);
const TWO = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
const SIGNED = { ...TWO, signDisplay: "exceptZero" } as const;
const Usdc = ({ raw }: { raw: bigint }) => (
  <>
    <Num value={Number(raw) / 1e6} /> USDC
  </>
);

/** Funding per hour (percent of notional) a side pays (positive) or earns, from the skew after this order. */
function fundingPctPerHour(longQty: bigint, shortQty: bigint, isLong: boolean): number {
  const r = Number(rate(longQty, shortQty)) / 1e18;
  const forSide = isLong ? r : -r;
  return forSide * 3600 * 100;
}
const fundingText = (pctPerHour: number) =>
  Math.abs(pctPerHour) < 0.00005 ? "None while balanced" : pctPerHour > 0 ? `You pay ${pctPerHour.toFixed(3)}% an hour` : `You earn ${(-pctPerHour).toFixed(3)}% an hour`;

/** Why the keeper refunded a request (perps.rs `PerpRefunded`). */
export const REFUND_REASONS: Record<number, string> = {
  1: "no newer report arrived within three minutes",
  2: "the index moved past your limit",
  3: "the trend is no longer active",
  4: "the margin after the fee was below 1 USDC",
  5: "the position was too small",
  6: "that side reached its open interest cap",
  7: "the index was still catching up a capped move",
};

export default function PerpTicket({ trend }: { trend: Trend }) {
  const account = useAccount();
  const client = useQueryClient();
  const now = useNow(5_000);
  const idx = indexState(trend, Math.floor(now / 1000));
  const market = usePerpMarket(trend.number);
  const acct = useTradingAccount(account.address);
  const onChain = useTrendAccount(trend.number);
  const balance = useUsdcBalance(account.address);
  const pool = usePool();
  const config = useProgramConfig();
  const [side, setSide] = useState<"long" | "short">("long");
  const [lev, setLev] = useState<(typeof LEVERAGES)[number]>("2");
  const [text, setText] = useState("");
  const tx = useTx();
  const isLong = side === "long";
  const margin = parseAmount(text, DECIMALS);
  const leverageBps = Number(lev) * 10_000;
  const terms = margin && idx.raw > 0n ? openTerms(margin, leverageBps, idx.raw) : null;
  const liq = terms ? liquidationIndex(isLong, terms.qty, idx.raw, terms.net) : null;
  const m = market.data;
  // Room this side has under its open interest cap at today's index (perps.rs `oi_cap`); the program checks
  // again at the fill index, and refunds an open that would pass it (reason 6). No market yet means none held.
  // The live trends (Active or Cooling) share the pool's open interest, as the program counts them.
  const listed = useTrends();
  const live = listed.data ? listed.data.trends.filter((t) => t.status === "active" || t.status === "cooling").length : null;
  const room = pool.data && market.isFetched && live !== null ? roomOnSide(pool.data, m ?? null, isLong, idx.raw, live) : null;
  const funding = terms ? fundingPctPerHour((m?.longQty ?? 0n) + (isLong ? terms.qty : 0n), (m?.shortQty ?? 0n) + (isLong ? 0n : terms.qty), isLong) : null;

  const closed = trend.status !== "active";
  const stale = !idx.fresh;
  const error = (() => {
    if (text.trim() === "") return null;
    if (!margin) return "Enter an amount";
    if (account.authenticated && balance.data && margin > balance.data.raw) return "More than your USDC balance";
    if (terms && terms.net < PERP.minMargin) return "The smallest margin is about 1.01 USDC";
    if (terms && room !== null && terms.notional > room) return room === 0n ? `The ${side} side is at its open interest cap for now` : `The ${side} side has room for ${money(room)} USDC of position size`;
    return null;
  })();

  const submit = async () => {
    if (!margin || !acct.data) return;
    const seq = acct.data.perpSeq;
    const limit = acceptableIndex(isLong, true, idx.raw, SLIPPAGE_PCT);
    const r = await tx.run(() => account.trade(requestOpen({ trendNumber: trend.number, slot: onChain.data!.slot, seq, isLong, margin, leverageBps, acceptableIndex: limit }), 200_000), {
      action: `Open ${side} ${lev}x`,
      done: `${isLong ? "Long" : "Short"} ${lev}x requested: it fills at the next report`,
      pending: confirmNote(account.kind, false),
    });
    if (r) {
      setText("");
      for (const key of [["perps"], ["perp-market"], ["account"]]) void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: portfolioKey(account.address) });
    }
  };

  // Until the config is read, whether opens are paused is unknown: a placeholder, not a form that may vanish.
  if (config.isPending) {
    return (
      <div className="flex flex-col gap-4" data-testid="perp-loading">
        <Skeleton className="h-11 rounded-xl" />
        <Skeleton className="h-[72px] rounded-xl" />
        <Skeleton className="h-64 rounded-xl" />
      </div>
    );
  }
  // While the program refuses perp opens, the ticket offers none; positions below still close and take margin.
  if (perpOpensPaused(config.data?.paused)) {
    return (
      <div className="flex flex-col gap-4" data-testid="perp-paused">
        <Note tone="warn">New perps are paused on Tredio for now. Open positions can still be closed and topped up with margin, and they settle as usual if the trend retires.</Note>
        {account.authenticated ? <Positions trend={trend} perpSeq={acct.data?.perpSeq} /> : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <Segmented
        label="Side"
        value={side}
        onChange={(v) => {
          setSide(v);
          tx.reset();
        }}
        options={[
          { value: "long", label: "Long", tone: "up" },
          { value: "short", label: "Short", tone: "down" },
        ]}
      />
      <AmountField label="Margin" unit="USDC" value={text} onChange={setText} balance={account.authenticated ? (balance.data?.raw ?? null) : undefined} decimals={DECIMALS} error={error} testId="perp-margin" />
      <div className="flex items-center justify-between gap-3">
        <span className="font-strong text-[12.5px] text-text-2">Leverage</span>
        <Segmented label="Leverage" size="sm" value={lev} onChange={setLev} className="w-[168px]" options={LEVERAGES.map((l) => ({ value: l, label: `${l}x` }))} />
      </div>
      <div className="flex flex-col gap-2 rounded-xl border border-line px-3.5 py-3" data-testid="perp-preview">
        <Row label="Index now" value={<Num value={trend.index} format={TWO} />} />
        <Row label="Fills at" value="The next report's index" tone="muted" />
        <Row label="Fills only if the index is" value={`${isLong ? "at most" : "at least"} ${points(Number(acceptableIndex(isLong, true, idx.raw, SLIPPAGE_PCT)) / 1e6)}`} tone="muted" />
        <Row label="Position size" value={terms ? <Usdc raw={terms.notional} /> : "-"} />
        <Row label={`Room on the ${side} side`} value={room === null ? "-" : <Usdc raw={room} />} tone="muted" />
        <Row
          label="Each index point"
          value={
            terms ? (
              <>
                <Num value={Number(terms.qty) / 1e18} prefix={isLong ? "+" : "-"} /> USDC if it rises
              </>
            ) : (
              "-"
            )
          }
        />
        <Row label="Opening fee" value={terms ? <Usdc raw={terms.fee} /> : "-"} tone="muted" />
        <Row label="Liquidation index, near" value={liq === null ? "-" : liq === 0n ? "None above 0" : <Num value={Number(liq) / 1e6} format={TWO} />} tone={liq ? "warn" : undefined} />
        <Row label="Funding" value={funding === null ? "-" : fundingText(funding)} tone="muted" />
        <Row label="Most you can lose" value={margin ? <Usdc raw={margin} /> : "-"} tone="down" />
      </div>
      {closed ? (
        <Note tone="warn">This trend is no longer active, so new positions are closed. Open positions can still be closed, and settle at the final index if it retires.</Note>
      ) : stale && trend.rotatingOut ? (
        <Note tone="warn">This trend is rotating out, so its index no longer updates and new positions are closed. Open positions settle at its last index when it retires.</Note>
      ) : stale ? (
        <Note tone="warn">The index is between reports. Requests resume with the next one, usually within a minute.</Note>
      ) : null}
      <SubmitButton tone={isLong ? "up" : "down"} disabled={!terms || Boolean(error) || closed || stale || !acct.data || !onChain.data} loading={tx.busy} onClick={() => void submit()} testId="perp-submit">
        Request {side} {lev}x
      </SubmitButton>
      <TxStatus tx={tx} filledLabel="Requested" testId="perp-tx" />
      <Note>
        Your request fills at the next oracle report, usually within a minute, so nobody fills at an index already reported, and the index moves only when a source sends a new reading. If no report comes within three minutes, or the index passes your limit, the margin comes back. Isolated margin: a position can lose its margin and never more; liquidation comes when equity falls below 10% of size.
      </Note>
      {account.authenticated ? <Positions trend={trend} perpSeq={acct.data?.perpSeq} /> : null}
    </div>
  );
}

function Positions({ trend, perpSeq }: { trend: Trend; perpSeq: bigint | undefined }) {
  const account = useAccount();
  const perps = usePerps(account.address, perpSeq);
  const market = usePerpMarket(trend.number);
  const mine = (perps.data ?? []).filter((p) => p.trendNumber === trend.number);
  // data-state tells a test (and nothing visible) whether the list has loaded or is simply empty.
  if (mine.length === 0) return <div hidden data-testid="perp-positions" data-state={perps.isFetched ? "loaded" : "loading"} />;
  return (
    <Section title="Your positions" className="border-t border-line pt-5">
      <ul className="flex flex-col gap-3" data-testid="perp-positions" data-state="loaded">
        {mine.map((p) => (
          <PositionRow key={p.address} p={p} index={trend.index} market={market.data ?? null} retired={trend.status === "retired"} />
        ))}
      </ul>
    </Section>
  );
}

/** One perp request or position: its state, PnL at the current index, and its actions. */
/** One position; `as="div"` when it sits inside another list item (the portfolio). */
export function PositionRow({ p, index, market, retired, as: Tag = "li" }: { p: PerpView; index: number; market: tredio.PerpMarket | null; retired: boolean; as?: "li" | "div" }) {
  const account = useAccount();
  const client = useQueryClient();
  const now = useNow(1_000);
  const tx = useTx();
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const add = parseAmount(text, DECIMALS);
  const indexRaw = BigInt(Math.round(index * 1e6));
  const open = p.state !== "pending-open";
  const eq = open && market ? perpEquity({ isLong: p.isLong, qty: p.qty, entryIndex: p.entryIndex, margin: p.margin, entryFunding: p.entryFunding }, market, indexRaw, BigInt(Math.floor(now / 1000))) : null;
  const pnl = eq ? Number(eq.equity - p.margin) / 1e6 : 0;
  const pnlPct = eq && p.margin > 0n ? (pnl / (Number(p.margin) / 1e6)) * 100 : 0;
  const liq = open ? liquidationIndex(p.isLong, p.qty, p.entryIndex, p.margin) : null;
  const atRisk = eq ? eq.equity < ((p.qty * indexRaw) / 10n ** 18n) / 10n : false;

  const refresh = () => {
    for (const key of [["perps"], ["account"], ["perp-market"]]) void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ queryKey: portfolioKey(account.address) });
  };
  const close = async () => {
    if (await tx.run(() => account.trade(requestClose(p.address, acceptableIndex(p.isLong, false, indexRaw, SLIPPAGE_PCT))), { action: `Close ${p.isLong ? "long" : "short"}`, done: "Close requested: it fills at the next report", pending: confirmNote(account.kind, false) })) refresh();
  };
  const topUp = async () => {
    if (!add) return;
    if (await tx.run(() => account.trade(addMargin(p.address, add)), { action: "Add margin", done: "Margin added", pending: confirmNote(account.kind, false) })) {
      setText("");
      setAdding(false);
      refresh();
    }
  };

  // Under half a cent shows as 0.00: neither a gain nor a loss.
  const pnlTone = Math.abs(pnl) < 0.005 ? "text-text-2" : pnl > 0 ? "text-up" : "text-down";
  return (
    <Tag className="flex flex-col gap-3 rounded-2xl border border-line px-3.5 py-3" data-testid="perp-position" data-state={p.state}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={p.isLong ? "up" : "down"}>
              {p.isLong ? "Long" : "Short"} {(p.leverageBps / 10_000).toFixed(p.leverageBps % 10_000 ? 1 : 0)}x
            </Badge>
            {p.state !== "open" ? (
              <Badge tone="neutral" icon={<Hourglass className="size-3" aria-hidden />}>
                {p.state === "pending-open" ? "Opening" : "Closing"}
              </Badge>
            ) : null}
            {atRisk ? (
              <Badge tone="warn" icon={<AlertTriangle className="size-3" aria-hidden />}>
                At risk
              </Badge>
            ) : null}
          </div>
          <p className="num mt-1.5 text-[12.5px] text-text-2">
            {open ? (
              <>
                {points(Number(p.entryIndex) / 1e6)} to {points(index)}, margin {money(p.margin)}
              </>
            ) : (
              <>Margin {money(p.margin)} in escrow</>
            )}
          </p>
        </div>
        {open ? (
          <div className="text-right">
            <p className={cn("num font-strong text-[15px]", pnlTone)}>
              <Num value={pnl} format={SIGNED} flash={false} /> USDC
            </p>
            <p className={cn("num text-[12px]", pnlTone)}>
              <Num value={pnlPct} format={{ minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: "exceptZero" }} suffix="%" flash={false} />
            </p>
          </div>
        ) : null}
      </div>
      {p.state !== "open" ? (
        <p className="text-[12.5px] leading-[18px] text-text-2" data-testid="perp-pending">
          {p.state === "pending-open" ? "Fills at the next report's index" : "Closes at the next report's index"}, if it is {p.isLong === (p.state === "pending-open") ? "at most" : "at least"} {points(Number(p.acceptableIndex) / 1e6)}.{" "}
          {p.state === "pending-close" ? (
            <span className="text-text-3">A close has no time limit: it waits for that report.</span>
          ) : p.deadline * 1000 > now ? (
            <span className="num text-text-3">Refundable in {countdown(p.deadline, now)} if no report comes.</span>
          ) : (
            <span className="text-text-3">Waiting for the keeper.</span>
          )}
        </p>
      ) : liq !== null ? (
        <p className="num text-[12px] text-text-3">Liquidation near {points(Number(liq) / 1e6)}</p>
      ) : null}
      {retired ? (
        <Note>The trend retired, so this position settles at its final index, with no fee.</Note>
      ) : p.state !== "open" ? null : adding ? (
        <div className="flex flex-col gap-2">
          <AmountField label="Add margin" unit="USDC" value={text} onChange={setText} decimals={DECIMALS} testId="perp-add-margin" />
          <div className="grid grid-cols-2 gap-2">
            <Button tone="ghost" onClick={() => setAdding(false)} disabled={tx.busy}>
              Cancel
            </Button>
            <Button tone="secondary" disabled={!add} loading={tx.busy} onClick={() => void topUp()}>
              Add {add ? tokenAmount(add, DECIMALS) : ""}
            </Button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          <Button tone="secondary" size="sm" onClick={() => setAdding(true)} disabled={tx.busy} data-testid="perp-add">
            Add margin
          </Button>
          <Button tone="danger" size="sm" loading={tx.busy} onClick={() => void close()} data-testid="perp-close">
            Close
          </Button>
        </div>
      )}
      <TxStatus tx={tx} filledLabel="Requested" testId="perp-position-tx" />
    </Tag>
  );
}
