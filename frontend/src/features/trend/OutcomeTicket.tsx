"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Clock, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AnimateHeight, Button, cn, Empty, ErrorNote, Field, Num, Row, Segmented, Switch, TxStatus } from "@/components/ui";
import { portfolioKey } from "@/features/portfolio/keys";
import { useAccount } from "@/lib/account/AccountProvider";
import { history, type Trend } from "@/lib/api";
import { DEPLOYMENT } from "@/lib/config";
import { cents, countdown, points, tokenAmount, tokenNumber, usdc } from "@/lib/format";
import { useUsdcBalance } from "@/lib/hooks/queries";
import { pulse, revealInPanel } from "@/lib/scroll";
import { eventsNamed } from "@/lib/solana/events";
import { cancelOrder, collectSeat, mintSets, placeOrder, redeemSets, redeemWinnings } from "@/lib/trade/builders";
import { band, cost, type Dir, effectiveTick, LOT, MAX_TICK, MIN_REST_USDC, MIN_TICK, mid, parseAmount, type Side, sizeForBudget, sweep, toLots } from "@/lib/trade/math";
import { type Book, ownOrders, type SeriesView } from "@/lib/trade/reads";
import { NotFilled, type TxLabels, useTx } from "@/lib/trade/useTx";
import { DepthLadder } from "./Depth";
import { indexState, useBook, useFairParams, usePosition, useSeries } from "./data";
import { AmountField, confirmNote, Note, Section, SubmitButton, useNow } from "./ticket";

/**
 * Up or down on a trend's attention: each series asks whether the index closes above where it
 * opened. Up and Down trade on Tredio's order book on Solana; a pair of one Up and one Down always
 * mints and redeems for exactly 1 USDC, and each winning token pays 1 USDC at settlement.
 *
 * Every order goes out from the trading session without a prompt, and the program anchors it: a
 * session's buy fills at most 0.10 USDC above the value the attention index implies, a sell at
 * least 0.10 below, so a stolen session key cannot dump the account's tokens into a book it
 * controls. Market orders are immediate-or-cancel at the band's edge; limit orders rest at the
 * trader's price (tightened to the band), optionally post-only.
 */

const DECIMALS = 6;
const WINDOW_LABEL: Record<number, string> = { 86_400: "24H", 604_800: "7D" };
const label = (w: number) => WINDOW_LABEL[w] ?? `${Math.round(w / 60)}M`;

type Kind = "market" | "limit";

/** Series with the 24-hour one first: it opens the ticket and leads the trade bar. */
export const orderSeries = (list: readonly SeriesView[]) => [...list].sort((a, b) => (a.window === 86_400 ? -1 : b.window === 86_400 ? 1 : a.window - b.window));

/** Cents, as the ticket shows a price: one decimal and a "c". */
export const CENTS = { format: { minimumFractionDigits: 1, maximumFractionDigits: 1 }, suffix: "c" } as const;

/** The best price of a side's book in USDC per token, or null. */
export const best = (book: Book | null | undefined, side: Side, which: "bid" | "ask") => {
  const o = which === "bid" ? book?.orders[side].bids[0] : book?.orders[side].asks[0];
  return o ? o.tick / 1000 : null;
};

export default function OutcomeTicket({ trend, initialSide = "up" }: { trend: Trend; initialSide?: Side }) {
  const series = useSeries(trend.number);
  const list = useMemo(() => orderSeries(series.data ?? []), [series.data]);
  const [picked, setPicked] = useState<number | null>(null);
  const current = list.find((s) => s.window === picked) ?? list[0];

  if (series.isLoading) return <div className="skeleton h-[420px]" />;
  if (!series.data && series.isError) return <ErrorNote message="Solana did not answer, so this market could not load." onRetry={() => void series.refetch()} />;
  if (!current) {
    return <Empty className="py-10" icon={<Clock className="size-6" />} title="No series yet" body="The first Up or down series opens shortly after a trend lists. Check back in a minute." />;
  }
  return (
    <div className="flex flex-col gap-5">
      {list.length > 1 ? <Segmented label="Series window" size="sm" value={String(current.window)} onChange={(v) => setPicked(Number(v))} options={[...list].sort((a, b) => a.window - b.window).map((s) => ({ value: String(s.window), label: label(s.window) }))} /> : null}
      <SeriesBody key={current.id.toString()} trend={trend} series={current} initialSide={initialSide} />
    </div>
  );
}

/**
 * Why the book did not rest an order (the program's `OrderSkipped` reasons in book.rs). What
 * filled before the skip stays filled.
 */
export function skipMessage(reason: number, at: string, someFilled: boolean): string {
  const rest = someFilled ? "What filled stands; the rest was not placed" : "Not placed";
  switch (reason) {
    case 1:
      return `Not placed: at ${at} the order would have crossed the book, and post-only orders only rest. Nothing was spent.`;
    case 2:
      return `${rest}: the order reached its fill limit, and resting the rest at ${at} would cross the book.`;
    case 3:
      return `${rest}: an order rests only when it locks at least 0.10 USDC.`;
    case 4:
      return `${rest}: the book is full and ${at} is not better than its worst order.`;
    case 5:
      return `${rest}: every maker seat in this market is taken, and an order takes the weakest seat only by locking more than it does. Try a larger order.`;
    case 6:
      return `${rest}: orders rest within 0.25 USDC of the attention-implied price, and ${at} is further away.`;
    default:
      return `${rest} at ${at}.`;
  }
}

function SeriesBody({ trend, series: s, initialSide }: { trend: Trend; series: SeriesView; initialSide: Side }) {
  const account = useAccount();
  const position = useRef<HTMLElement>(null);
  const [settled, setSettled] = useState(0);
  const now = useNow();
  const holdings = usePosition(account.address, s);
  const book = useBook(s.market);
  const up = holdings.data?.up ?? 0n;
  const down = holdings.data?.down ?? 0n;
  const expired = now / 1000 >= s.expiry;
  const opening = Number(s.openingIndex) / 1e6;
  const above = trend.index > opening;

  return (
    <div className="flex flex-col gap-5">
      <div className="rounded-2xl bg-surface-2 px-4 py-3.5">
        <p className="font-strong text-[15px] leading-6 text-text">
          Will attention close above <span className="num">{points(opening)}</span>?
        </p>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-text-2">
          <span className="flex items-center gap-1.5">
            <Clock className="size-3.5 text-text-3" aria-hidden />
            {expired ? "Closed" : <span className="num">Closes in {countdown(s.expiry, now)}</span>}
          </span>
          <span className="num">
            Now {points(trend.index)} <span className={above ? "text-up" : "text-down"}>({above ? "above" : "at or below"})</span>
          </span>
        </div>
      </div>
      {s.outcome === "open" && !expired && opening >= 100 ? (
        <Note tone="warn">This series opened at the index&rsquo;s cap of 100, so Up cannot win (a tie goes to Down). A new series opens once the index is below 100.</Note>
      ) : null}
      {s.outcome !== "open" ? (
        <Settled series={s} up={up} down={down} />
      ) : expired ? (
        <Note>This series has closed. It settles at the first report after its expiry, usually within a few minutes; then winnings redeem here.</Note>
      ) : (
        <Trade trend={trend} series={s} book={book.data ?? null} up={up} down={down} initialSide={initialSide} onFilled={() => revealInPanel(position.current)} onFinal={() => setSettled((n) => n + 1)} />
      )}
      {account.authenticated && s.outcome === "open" && !expired ? <Pairs series={s} book={book.data ?? null} up={up} down={down} sectionRef={position} settled={settled} /> : null}
      {account.authenticated && book.data ? <BookFunds series={s} book={book.data} /> : null}
    </div>
  );
}

/** Calls `fn` once each time the transaction reaches `stage`. */
function useOnStage(stage: string, at: string, fn: () => void) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  useEffect(() => {
    if (stage === at) latest.current();
  }, [stage, at]);
}

const toTick = (centsText: string) => {
  const v = Number(centsText.replace(/,/g, "."));
  return Number.isFinite(v) && v > 0 ? Math.round(v * 10) : null;
};

/** Invalidates everything a series trade changes. */
function useRefresh() {
  const client = useQueryClient();
  const account = useAccount();
  return () => {
    for (const key of [["position"], ["account"], ["book"], ["perps"]]) void client.invalidateQueries({ queryKey: key });
    void client.invalidateQueries({ queryKey: portfolioKey(account.address) });
  };
}

function Trade({ trend, series: s, book, up, down, initialSide, onFilled, onFinal }: { trend: Trend; series: SeriesView; book: Book | null; up: bigint; down: bigint; initialSide: Side; onFilled: () => void; onFinal: () => void }) {
  const account = useAccount();
  const refresh = useRefresh();
  const balance = useUsdcBalance(account.address);
  const now = useNow(5_000);
  const [kind, setKind] = useState<Kind>("market");
  const [mode, setMode] = useState<Dir>("buy");
  const [side, setSide] = useState<Side>(initialSide);
  const [postOnly, setPostOnly] = useState(true);
  const [text, setText] = useState("");
  const [limitText, setLimitText] = useState("");
  const tx = useTx();
  useOnStage(tx.stage, "filled", onFilled);
  useOnStage(tx.stage, "final", onFinal);

  const feeBps = Number(DEPLOYMENT.params.bookTakerFeeBps ?? 20);
  const idx = indexState(trend, Math.floor(now / 1000));
  const fairParams = useFairParams();
  const bnd = band(side, idx.raw, s.openingIndex, s.expiry - Math.floor(now / 1000), fairParams);
  const fair = Number(bnd.fair) / 1e6;
  const held = side === "up" ? up : down;
  const sideName = side === "up" ? "Up" : "Down";
  const buy = mode === "buy";
  const makers = buy ? (book?.orders[side].asks ?? []) : (book?.orders[side].bids ?? []);
  const edge = buy ? bnd.buyMax : bnd.sellMin;

  // Market: USDC in for a buy (sized against the asks within the band), tokens in for a sell. Limit: tokens either way.
  const raw = parseAmount(text, DECIMALS);
  const size = raw === null ? null : kind === "market" && buy ? sizeForBudget(makers, raw, edge, feeBps) : toLots(raw);
  const quote = kind === "market" && size !== null && size > 0n ? sweep(makers, mode, size, edge, feeBps) : null;
  const unbounded = kind === "market" && raw !== null && raw > 0n ? sweep(makers, mode, buy ? sizeForBudget(makers, raw, buy ? MAX_TICK : MIN_TICK, feeBps) : toLots(raw), buy ? MAX_TICK : MIN_TICK, feeBps) : null;
  const requested = toTick(limitText);
  const tick = requested === null ? null : effectiveTick(mode, requested, bnd);
  const clamped = requested !== null && tick !== requested;
  const limitFunds = kind === "limit" && size && tick ? (buy ? (size / LOT) * BigInt(tick) : size) : null;
  const spendable = buy ? (balance.data?.raw ?? null) : held;

  const error = (() => {
    if (text.trim() === "") return null;
    if (raw === null || raw === 0n) return "Enter an amount";
    if (kind === "limit") {
      if (size === null || size === 0n) return "At least 0.001";
      if (tick === null || tick < MIN_TICK || tick > MAX_TICK) return null;
      if (cost(size, tick) < MIN_REST_USDC) return "A resting order must be worth at least 0.10 USDC";
      if (account.authenticated && buy && balance.data && limitFunds !== null && limitFunds > balance.data.raw) return `Needs ${usdc(Number(limitFunds) / 1e6)} USDC`;
      if (account.authenticated && !buy && size > held) return `You hold ${tokenAmount(held, DECIMALS)}`;
      return null;
    }
    if (account.authenticated && spendable !== null && raw > spendable) return buy ? "More than your USDC balance" : `You hold ${tokenAmount(held, DECIMALS)}`;
    if (quote === null || quote.filled === 0n) return unbounded && unbounded.filled > 0n ? "Nothing rests within 0.10 of the attention-implied price" : "The book has nothing to fill this right now";
    if (!buy && quote.partial) return `Only ${tokenAmount(quote.filled, DECIMALS)} fills within 0.10 of the implied price right now`;
    return null;
  })();
  const limitError = kind === "limit" && limitText.trim() !== "" && (requested === null || requested < MIN_TICK || requested > MAX_TICK) ? "Between 0.1c and 99.9c" : null;

  const submitMarket = async () => {
    if (!size || !quote || !account.address) return;
    const labels: TxLabels = buy
      ? { action: `Buy ${sideName}`, done: `Bought ${sideName}`, pending: confirmNote(account.kind, false) }
      : { action: `Sell ${sideName}`, done: `Sold ${sideName}`, pending: confirmNote(account.kind, false) };
    const r = await tx.run(async () => {
      const sent = await account.trade(placeOrder(s, { side, dir: mode, tick: edge, size, tif: "ioc" }));
      const fills = eventsNamed(sent.events, "Trade");
      if (fills.length === 0) throw new NotFilled("Nothing filled: the book moved away from the attention-implied price before the order landed. Nothing was spent.", sent.signature);
      return sent;
    }, labels);
    if (r) {
      setText("");
      refresh();
    }
  };

  const submitLimit = async () => {
    if (!size || !tick || !account.address) return;
    const at = cents(tick / 1000);
    const r = await tx.run(
      async () => {
        // When every maker seat is taken, the order names the weakest one, which it takes by locking more.
        const seated = book?.seats.some((x) => x.owner === account.address) ?? false;
        const sent = await account.trade(placeOrder(s, { side, dir: mode, tick, size, tif: postOnly ? "postOnly" : "gtc" }, seated ? null : (book?.weakestSeat ?? null)));
        const skipped = eventsNamed(sent.events, "OrderSkipped")[0];
        if (skipped) throw new NotFilled(skipMessage(skipped.reason, at, eventsNamed(sent.events, "Trade").length > 0), sent.signature);
        return sent;
      },
      { action: `${buy ? "Buy" : "Sell"} ${sideName} at ${at}`, done: `Limit ${buy ? "buy" : "sell"} placed: ${tokenAmount(size, DECIMALS)} ${sideName} at ${at}`, pending: confirmNote(account.kind, false) },
    );
    if (r) {
      setText("");
      refresh();
    }
  };

  if (!s.market) return <Note>The book is opening for this series. Trading starts within a minute or two; meanwhile you can mint pairs below.</Note>;

  const sidePrice = (x: Side) => best(book, x, buy ? "ask" : "bid");
  const payout = quote && buy ? Number(quote.filled) / 1e6 : null;
  const spent = quote && buy ? Number(quote.usdc + quote.fee) / 1e6 : null;
  const reset = () => {
    setText("");
    tx.reset();
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
        <Segmented
          label="Buy or sell"
          value={mode}
          onChange={(m) => {
            setMode(m);
            reset();
          }}
          options={[
            { value: "buy", label: "Buy" },
            { value: "sell", label: "Sell" },
          ]}
        />
        <Segmented
          label="Order type"
          value={kind}
          onChange={(k) => {
            setKind(k);
            reset();
            if (k === "limit" && !limitText) {
              const p = sidePrice(side) ?? fair;
              setLimitText((p * 100).toFixed(1));
            }
          }}
          options={[
            { value: "market", label: "Market" },
            { value: "limit", label: "Limit" },
          ]}
          className="w-[164px]"
        />
      </div>
      <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Side">
        {(["up", "down"] as const).map((x) => {
          const p = sidePrice(x);
          const active = side === x;
          return (
            <button
              key={x}
              type="button"
              role="radio"
              aria-checked={active}
              data-testid={`outcome-side-${x}`}
              onClick={() => {
                setSide(x);
                tx.reset();
              }}
              className={cn("flex flex-col items-start rounded-2xl border px-4 py-3 text-left transition-colors", active ? (x === "up" ? "border-up bg-up-soft" : "border-down bg-down-soft") : "border-line bg-surface-2 hover:border-line-strong")}
            >
              <span className={cn("font-strong text-[13px]", x === "up" ? "text-up" : "text-down")}>{x === "up" ? "Up" : "Down"}</span>
              <span className="num-display mt-0.5 font-display text-[26px] leading-tight text-text">
                <Num value={p === null ? null : p * 100} {...CENTS} />
              </span>
              <span className="text-[11.5px] text-text-3">{buy ? "to buy" : "to sell"}</span>
            </button>
          );
        })}
      </div>
      {book ? <DepthLadder book={book} side={side} fairTick={bnd.fairTick} band={{ low: bnd.sellMin, high: bnd.buyMax }} /> : null}
      {kind === "limit" ? (
        <>
          <Field
            label={`Price per ${sideName}`}
            suffix="c"
            inputMode="decimal"
            autoComplete="off"
            placeholder="50.0"
            value={limitText}
            onChange={(e) => setLimitText(e.target.value.replace(/[^\d.,]/g, ""))}
            error={limitError}
            hint={clamped && tick ? `Your session's band limits this to ${cents(tick / 1000)}.` : `Session orders stay within ${cents(bnd.sellMin / 1000)} to ${cents(bnd.buyMax / 1000)}.`}
            data-testid="outcome-limit-price"
          />
          <label className="flex items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5 text-[13px] text-text-2">
            <span>
              <span className="font-strong text-text">Post only</span> &middot; rests without taking, or is skipped
            </span>
            <Switch checked={postOnly} onChange={setPostOnly} label="Post only" />
          </label>
        </>
      ) : null}
      <AmountField
        label={kind === "limit" ? `${sideName} to ${buy ? "buy" : "sell"}` : buy ? "You pay up to" : `${sideName} to sell`}
        unit={kind === "market" && buy ? "USDC" : sideName}
        value={text}
        onChange={(v) => {
          setText(v);
          if (tx.stage !== "pending") tx.reset();
        }}
        balance={account.authenticated ? (kind === "limit" && buy ? undefined : spendable) : undefined}
        decimals={DECIMALS}
        error={error}
        testId="outcome-amount"
      />
      <div className="flex flex-col gap-2 rounded-xl border border-line px-3.5 py-3">
        {kind === "limit" ? (
          <>
            <Row label={buy ? "Locked on the book" : "Tokens on the book"} value={limitFunds !== null ? (buy ? `${usdc(Number(limitFunds) / 1e6)} USDC` : `${tokenAmount(limitFunds, DECIMALS)} ${sideName}`) : "-"} />
            <Row label={buy ? `Pays if ${sideName} wins` : "You receive when filled"} value={size && tick ? (buy ? `${usdc(Number(size) / 1e6)} USDC` : `${usdc((Number(size) / 1e6) * (tick / 1000))} USDC`) : "-"} />
            <Row label="Attention-implied price" value={cents(fair)} tone="muted" />
          </>
        ) : buy ? (
          <>
            <Row label={`${sideName} you get`} value={quote ? tokenAmount(quote.filled, DECIMALS) : "-"} />
            <Row label="Average price" value={quote?.average ? cents(quote.average) : "-"} />
            <Row label={`Pays if ${sideName} wins`} value={payout !== null && spent ? `${usdc(payout)} USDC (${payout >= spent ? "+" : ""}${(((payout - spent) / spent) * 100).toFixed(0)}%)` : "-"} tone={payout !== null ? "up" : undefined} />
            <Row label="You pay, fee included" value={spent !== null ? `${usdc(spent)} USDC` : "-"} tone="muted" />
          </>
        ) : (
          <>
            <Row label="You receive" value={quote ? `${usdc(Number(quote.usdc - quote.fee) / 1e6)} USDC` : "-"} />
            <Row label="Average price" value={quote?.average ? cents(quote.average) : "-"} />
          </>
        )}
        {kind === "market" ? <Row label={buy ? "You pay at most" : "You receive at least"} value={`${cents(edge / 1000)} per ${sideName}`} tone="muted" /> : null}
        <Row label={kind === "market" ? "Taker fee" : "Taker fee if it crosses"} value={`${feeBps / 100}%`} tone="muted" />
      </div>
      {!idx.fresh ? (
        <Note tone="warn">
          {trend.rotatingOut ? "This trend is rotating out, so its index no longer updates and session orders are closed. This round settles at its last index when it retires." : "The attention index is between reports, so session orders wait for the next one, usually within a minute."}
        </Note>
      ) : null}
      {kind === "market" && quote?.partial && buy && quote.filled > 0n ? (
        <button type="button" onClick={() => setKind("limit")} className="self-start text-[12.5px] font-strong text-primary underline-offset-4 hover:underline">
          Place a limit order for the rest instead
        </button>
      ) : null}
      {kind === "market" ? (
        <SubmitButton tone={side === "up" ? "up" : "down"} disabled={!quote || Boolean(error) || quote.filled === 0n || !idx.fresh} loading={tx.busy} onClick={() => void submitMarket()} testId="outcome-submit">
          {buy ? `Buy ${sideName}` : `Sell ${sideName}`}
          {raw && buy ? ` for up to ${usdc(Number(raw) / 1e6)} USDC` : ""}
        </SubmitButton>
      ) : (
        <SubmitButton tone={side === "up" ? "up" : "down"} disabled={!size || !tick || Boolean(limitError) || Boolean(error) || !idx.fresh} loading={tx.busy} onClick={() => void submitLimit()} testId="outcome-limit-submit">
          {buy ? "Place limit buy" : "Place limit sell"}
          {tick ? ` at ${cents(tick / 1000)}` : ""}
        </SubmitButton>
      )}
      <TxStatus tx={tx} filledLabel={kind === "limit" ? "Placed" : buy ? "Bought" : "Sold"} testId="outcome-tx" />
      <Note>
        Each {sideName} token pays 1 USDC if attention closes {side === "up" ? "above" : "at or below"} {points(opening(s))}, and nothing otherwise. Your session signs orders without a prompt and the program keeps them within 0.10 of the attention-implied price.
      </Note>
      {trend.status !== "active" ? <Note tone="warn">This trend is {trend.status}: new pairs cannot be minted, but the book stays open until the series closes.</Note> : null}
    </div>
  );
}

const opening = (s: SeriesView) => Number(s.openingIndex) / 1e6;

/** Complete sets: mint a pair for 1 USDC, or redeem a pair back for 1 USDC. */
function Pairs({ series: s, book, up, down, sectionRef, settled }: { series: SeriesView; book: Book | null; up: bigint; down: bigint; sectionRef: React.RefObject<HTMLElement | null>; settled: number }) {
  const account = useAccount();
  const refresh = useRefresh();
  const balance = useUsdcBalance(account.address);
  const costs = useQuery({ queryKey: [...portfolioKey(account.address), "history", "outcomes"], enabled: Boolean(account.address), refetchInterval: 30_000, retry: false, queryFn: () => history.outcomes(account.address!) });
  const row = costs.data?.holdings.find((h) => BigInt(h.series) === s.id);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const tx = useTx();
  const mintForm = useRef<HTMLDivElement>(null);
  const pairs = up < down ? up : down;
  const amount = parseAmount(text, DECIMALS);
  const tooMuch = amount !== null && balance.data !== undefined && amount > balance.data.raw;
  const midOf = (side: Side) => {
    const m = mid(book?.orders[side].bids ?? [], book?.orders[side].asks ?? []).mid;
    return m === null ? null : m / 1000;
  };

  const run = async (build: Parameters<typeof account.trade>[0], labels: TxLabels) => {
    const r = await tx.run(() => account.trade(build), { ...labels, pending: confirmNote(account.kind, false) });
    if (r) {
      setText("");
      refresh();
    }
  };

  return (
    <Section
      ref={sectionRef}
      title="Your position"
      action={
        <button
          type="button"
          onClick={() => {
            if (!open) setTimeout(() => revealInPanel(mintForm.current), 280);
            setOpen((o) => !o);
          }}
          aria-expanded={open}
          className="flex items-center gap-1 text-[12.5px] text-text-3 transition-colors hover:text-text"
          data-testid="pairs-toggle"
        >
          Pairs
          <ChevronDown className={cn("size-3.5 transition-transform", open && "rotate-180")} aria-hidden />
        </button>
      }
      className="border-t border-line pt-5"
    >
      <div className="grid grid-cols-2 gap-2">
        <Holding label="Up" amount={up} tone="up" position={row ? BigInt(row.upPosition) : null} cost={row ? BigInt(row.upCostBasis) : null} price={midOf("up")} settled={settled} />
        <Holding label="Down" amount={down} tone="down" position={row ? BigInt(row.downPosition) : null} cost={row ? BigInt(row.downCostBasis) : null} price={midOf("down")} settled={settled} />
      </div>
      {pairs > 0n ? (
        <Button tone="secondary" block loading={tx.busy} onClick={() => void run(redeemSets(s, pairs), { action: "Redeem pairs", done: `Redeemed ${tokenAmount(pairs, DECIMALS)} pairs for ${usdc(Number(pairs) / 1e6)} USDC` })} data-testid="redeem-pairs">
          Redeem {tokenAmount(pairs, DECIMALS)} pairs for {usdc(Number(pairs) / 1e6)} USDC
        </Button>
      ) : null}
      <AnimateHeight className="-mt-3">
        {open ? (
          <div ref={mintForm} className="flex flex-col gap-3 pt-3">
            <AmountField label="Mint pairs" unit="USDC" value={text} onChange={setText} balance={balance.data?.raw ?? null} decimals={DECIMALS} error={tooMuch ? "More than your USDC balance" : null} hint="Each USDC mints one Up and one Down. A pair always redeems for 1 USDC." testId="mint-amount" />
            <Button block tone="secondary" disabled={!amount || tooMuch} loading={tx.busy} onClick={() => amount && void run(mintSets(s, amount), { action: "Mint pairs", done: `Minted ${tokenAmount(amount, DECIMALS)} pairs` })} data-testid="mint-pairs">
              {amount ? `Mint ${tokenAmount(amount, DECIMALS)} pairs` : "Mint pairs"}
            </Button>
          </div>
        ) : null}
      </AnimateHeight>
      <TxStatus tx={tx} filledLabel="Done" testId="pairs-tx" />
    </Section>
  );
}

/** A side held: the amount, and its average cost and PnL when the indexer's book covers it (or its value). */
function Holding({ label, amount, tone, position, cost, price, settled }: { label: string; amount: bigint; tone: "up" | "down"; position: bigint | null; cost: bigint | null; price: number | null; settled: number }) {
  const tile = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (settled > 0) pulse(tile.current);
  }, [settled]);
  const covered = position !== null && cost !== null && position > 0n && position === amount;
  const average = covered ? Number(cost) / Number(position) : null;
  const pnl = covered && price !== null ? (Number(amount) / 1e6) * price - Number(cost) / 1e6 : null;
  return (
    <div ref={tile} className="rounded-xl bg-surface-2 px-3.5 py-2.5">
      <p className={cn("font-strong text-[12px]", tone === "up" ? "text-up" : "text-down")}>{label}</p>
      <p className="num mt-0.5 font-strong text-[16px] text-text">
        <Num value={tokenNumber(amount, DECIMALS)} testId={`holding-${label.toLowerCase()}`} />
      </p>
      <p className="num mt-0.5 truncate text-[11.5px] leading-4 text-text-3" data-testid={`entry-${label.toLowerCase()}`}>
        {amount === 0n ? (
          "None held"
        ) : average !== null ? (
          <>
            Avg {cents(average)}
            {pnl !== null ? (
              <>
                {" "}
                · <span className={pnl > 0.005 ? "text-up" : pnl < -0.005 ? "text-down" : undefined}>{usdc(pnl, { sign: true })}</span>
              </>
            ) : null}
          </>
        ) : price !== null ? (
          `Worth ${usdc((Number(amount) / 1e6) * price)}`
        ) : (
          "No price yet"
        )}
      </p>
    </div>
  );
}

/** The account's resting orders in this book (cancel without a prompt) and what the book holds for it from fills (collect). */
function BookFunds({ series: s, book }: { series: SeriesView; book: Book }) {
  const account = useAccount();
  const refresh = useRefresh();
  const collect = useTx();
  const cancel = useTx();
  const [cancelling, setCancelling] = useState<string | null>(null);
  const mine = account.address ? ownOrders(book, account.address) : [];
  const seat = book.seats.find((x) => x.owner === account.address);
  const funds = seat ? ([["usdc", seat.usdc], ["up", seat.up], ["down", seat.down]] as const).filter(([, v]) => v > 0n) : [];
  if (mine.length === 0 && funds.length === 0) return null;
  return (
    <Section title="On the book" className="border-t border-line pt-5">
      {mine.length > 0 ? (
        <ul className="flex flex-col gap-2" data-testid="open-orders">
          {mine.map((o) => {
            const id = `${o.side}-${o.dir}-${o.seq}`;
            return (
              <li key={id} className="flex items-center justify-between gap-3 rounded-xl bg-surface-2 px-3.5 py-2.5 text-[13px]">
                <span className="num min-w-0 truncate">
                  <span className={o.dir === "buy" ? "text-up" : "text-down"}>{o.dir === "buy" ? "Buy" : "Sell"}</span> {tokenAmount(o.size, DECIMALS)} {o.side === "up" ? "Up" : "Down"} at {cents(o.tick / 1000)}
                </span>
                <Button
                  size="sm"
                  tone="ghost"
                  className="-my-1 shrink-0"
                  icon={<Trash2 className="size-3.5" aria-hidden />}
                  loading={cancel.busy && cancelling === id}
                  disabled={cancel.busy}
                  onClick={async () => {
                    setCancelling(id);
                    if (await cancel.run(() => account.trade(cancelOrder(s, o)), { action: "Cancel order", done: "Order cancelled", pending: confirmNote(account.kind, false) })) refresh();
                    setCancelling(null);
                  }}
                >
                  Cancel
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {funds.length > 0 ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5 text-[13px]">
          <span className="num min-w-0 text-text-2">{funds.map(([a, v]) => (a === "usdc" ? `${usdc(Number(v) / 1e6)} USDC` : `${tokenAmount(v, DECIMALS)} ${a === "up" ? "Up" : "Down"}`)).join(" · ")}</span>
          <Button
            size="sm"
            tone="secondary"
            className="-my-1 shrink-0"
            loading={collect.busy}
            onClick={async () => {
              if (await collect.run(() => account.trade(collectSeat(s)), { action: "Collect from the book", done: "Collected from the book", pending: confirmNote(account.kind, false) })) refresh();
            }}
            data-testid="book-collect"
          >
            Collect
          </Button>
        </div>
      ) : null}
      <TxStatus tx={cancel.stage !== "idle" ? cancel : collect} filledLabel="Done" testId="book-tx" />
    </Section>
  );
}

function Settled({ series: s, up, down }: { series: SeriesView; up: bigint; down: bigint }) {
  const account = useAccount();
  const refresh = useRefresh();
  const tx = useTx();
  const won = s.outcome;
  const payout = won === "up" ? up : won === "down" ? down : up / 2n + down / 2n;
  const redeem = async () => {
    if (await tx.run(() => account.trade(redeemWinnings(s, up, down)), { action: "Redeem", done: `Redeemed ${usdc(Number(payout) / 1e6)} USDC`, pending: confirmNote(account.kind, false) })) refresh();
  };
  return (
    <div className="flex flex-col gap-3">
      <div className={cn("rounded-xl px-4 py-3 text-[13.5px] leading-5", won === "up" ? "bg-up-soft" : won === "down" ? "bg-down-soft" : "bg-surface-2")}>
        <p className="font-strong text-text">{won === "up" ? "Up won." : won === "down" ? "Down won." : "Void."}</p>
        <p className="text-text-2">
          {won === "void"
            ? "No closing reading arrived in time, so every token redeems for 0.50 USDC."
            : `Attention closed ${won === "up" ? "above" : "at or below"} ${points(opening(s))} at ${points(Number(s.settlementIndex) / 1e6)}. The next series opens shortly.`}
        </p>
      </div>
      {account.authenticated && (up > 0n || down > 0n) ? (
        <>
          <SubmitButton tone="primary" disabled={payout === 0n} loading={tx.busy} onClick={() => void redeem()} testId="redeem-winnings">
            {payout > 0n ? `Redeem ${usdc(Number(payout) / 1e6)} USDC` : "Nothing to redeem"}
          </SubmitButton>
          <TxStatus tx={tx} filledLabel="Redeemed" testId="redeem-tx" />
        </>
      ) : null}
    </div>
  );
}
