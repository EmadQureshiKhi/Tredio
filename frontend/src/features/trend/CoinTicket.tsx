"use client";
import { type Address, createNoopSigner, type TransactionSigner } from "@solana/kit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Rocket, TrendingUp } from "lucide-react";
import { useState } from "react";
import { Badge, ErrorNote, ExplorerLink, Row, Segmented, TxStatus } from "@/components/ui";
import { portfolioKey } from "@/features/portfolio/keys";
import { useAccount } from "@/lib/account/AccountProvider";
import type { Trend } from "@/lib/api";
import { COIN_DECIMALS, explorerAddress, USDC_DECIMALS } from "@/lib/config";
import { price, tokenAmount, usdc } from "@/lib/format";
import { useUsdcBalance } from "@/lib/hooks/queries";
import { eventsNamed } from "@/lib/solana/events";
import { simulate } from "@/lib/solana/tx";
import { buyCoin, sellCoin } from "@/lib/trade/builders";
import { parseAmount } from "@/lib/trade/math";
import { COIN_STAGES, coinSpot } from "@/lib/trade/reads";
import { useTx } from "@/lib/trade/useTx";
import { useCurve, useHolding } from "./data";
import { AmountField, confirmNote, Note, SubmitButton } from "./ticket";

/**
 * Trend coins, the launch layer: one coin per trend on a bonding curve in USDC whose floor rises
 * with the trend's peak attention. When the curve's reserve reaches 2,000 USDC it graduates into a
 * built-in constant-product pool whose liquidity is locked for good, and trading continues there.
 *
 * Coin trades go out from the trading session (the daily cap covers them). Every quote is the
 * program's own answer: the trade is simulated as it would run now, and the order carries a 1%
 * slippage limit below it.
 */

const SLIPPAGE_BPS = 100n;
/** The share of a trade the curve keeps as its fee. */
const FEE_PCT = 1;
const GRADUATION_RESERVE = 2_000_000_000n;
const BASE_VIRTUAL_QUOTE = 2_000_000_000n;

/** A coin's price in USDC: four significant digits below a cent (curve coins start tiny). */
export const coinPrice = (v: number | null) => (v === null || !Number.isFinite(v) ? "-" : v >= 0.01 ? price(v) : new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 }).format(v));

export default function CoinTicket({ trend }: { trend: Trend }) {
  const curve = useCurve(trend.number);
  if (curve.isLoading) return <div className="skeleton h-[360px]" />;
  if (curve.isError && curve.data === undefined) return <ErrorNote message="Solana did not answer, so the coin could not load." onRetry={() => void curve.refetch()} />;
  if (!curve.data) return <NoCoin trend={trend} />;
  return <Trading trend={trend} />;
}

function NoCoin({ trend }: { trend: Trend }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col items-center gap-2 rounded-2xl bg-surface-2 px-5 py-7 text-center">
        <span className="flex size-11 items-center justify-center rounded-full bg-primary-soft text-primary">
          <Rocket className="size-5" aria-hidden />
        </span>
        <p className="mt-1 font-strong text-[15px] text-text">This trend&rsquo;s coin opens soon</p>
        <p className="max-w-[300px] text-[13px] leading-5 text-text-2">Each active trend gets one coin on a bonding curve in USDC. Its floor rises with the trend&rsquo;s peak attention, and it graduates into its own pool when the curve fills.</p>
      </div>
      {trend.status !== "active" ? <Note tone="warn">Coins open only while a trend is active.</Note> : null}
    </div>
  );
}

/** The program's own quote: the trade simulated now, read from its `CoinTrade` event. */
function useCoinQuote(trendNumber: number, mode: "buy" | "sell", amount: bigint | null, account: string | undefined, session: string | undefined) {
  return useQuery({
    queryKey: ["coin-quote", trendNumber, mode, amount?.toString(), account],
    enabled: Boolean(account && session) && amount !== null && amount > 0n,
    refetchInterval: 10_000,
    retry: false,
    queryFn: async () => {
      const ctx = (payer: TransactionSigner) => ({ account: account as Address, signer: createNoopSigner(session as Address), payer });
      const build = mode === "buy" ? buyCoin(trendNumber, amount!, 0n) : sellCoin(trendNumber, amount!, 0n);
      const r = await simulate((payer) => build(ctx(payer)));
      const trade = eventsNamed(r.events, "CoinTrade")[0];
      if (!r.ok || !trade) return { ok: false as const, reason: r.failure?.name ?? null };
      return { ok: true as const, coins: trade.coins, usdc: trade.usdc, fee: trade.fee, spotAfter: Number(trade.spotWad) / 1e18 / 1e6 };
    },
  });
}

function Trading({ trend }: { trend: Trend }) {
  const account = useAccount();
  const client = useQueryClient();
  const curve = useCurve(trend.number);
  const c = curve.data!.data;
  const mint = c.mint;
  const stage = COIN_STAGES[c.stage] ?? "curve";
  const balance = useUsdcBalance(account.address);
  const holding = useHolding(account.address, trend.number);
  const held = holding.data ?? 0n;
  const [mode, setMode] = useState<"buy" | "sell">("buy");
  const [text, setText] = useState("");
  const tx = useTx();
  const amount = parseAmount(text, mode === "buy" ? USDC_DECIMALS : COIN_DECIMALS);
  const quote = useCoinQuote(trend.number, mode, amount, account.address, account.session?.sessionKey);
  const spot = coinSpot(c);
  const q = quote.data?.ok ? quote.data : null;
  const out = q ? (mode === "buy" ? q.coins : q.usdc - q.fee) : undefined;
  // Without a session (signed out), an estimate at the current price.
  const estimate = !account.authenticated && amount ? (mode === "buy" ? (Number(amount) * 0.99) / spot : (Number(amount) * spot * 0.99) / 1e6) : null;
  const impact = q && spot > 0 ? Math.abs(q.spotAfter / spot - 1) : 0;
  const progress = Math.min(1, Number(c.math.reserve) / Number(GRADUATION_RESERVE));
  const floorBoost = Number(c.math.virtualQuote) / Number(BASE_VIRTUAL_QUOTE);

  const error = (() => {
    if (text.trim() === "") return null;
    if (amount === null) return "Enter an amount";
    if (account.authenticated && mode === "buy" && balance.data && amount > balance.data.raw) return "More than your USDC balance";
    if (account.authenticated && mode === "sell" && amount > held) return "More coins than you hold";
    if (out !== undefined && out <= 0n) return mode === "sell" ? "That many coins are worth less than 0.000001 USDC after the fee. Sell more" : "That buys less than one coin unit. Pay more";
    if (quote.data && !quote.data.ok) return quote.data.reason === "PriceImpact" ? "That moves the price more than 20%. Try a smaller amount" : quote.data.reason === "CurveClosed" ? "The curve is not taking trades right now" : "The program would refuse this trade right now";
    return null;
  })();

  const submit = async () => {
    if (!amount || out === undefined) return;
    const minOut = (out * (10_000n - SLIPPAGE_BPS)) / 10_000n;
    const labels = mode === "buy" ? { action: "Buy coins", done: `Bought ${tokenAmount(out, COIN_DECIMALS)} coins`, pending: confirmNote(account.kind, false) } : { action: "Sell coins", done: `Sold ${tokenAmount(amount, COIN_DECIMALS)} coins`, pending: confirmNote(account.kind, false) };
    if (await tx.run(() => account.trade(mode === "buy" ? buyCoin(trend.number, amount, minOut) : sellCoin(trend.number, amount, minOut), 250_000), labels)) {
      setText("");
      for (const key of [["curve"], ["holding"], ["account"], ["coin-quote"]]) void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: portfolioKey(account.address) });
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <ExplorerLink href={explorerAddress(mint)} className="max-w-full font-mono text-[12px]">
            <span className="truncate">Trend coin</span>
          </ExplorerLink>
          <p className="num-display mt-0.5 font-display text-[30px] leading-none text-text">
            {coinPrice(spot)} <span className="font-sans text-[13px] text-text-3">USDC</span>
          </p>
        </div>
        {floorBoost > 1.0001 ? (
          <Badge tone="up" icon={<TrendingUp className="size-3" aria-hidden />}>
            Floor {floorBoost.toFixed(2)}x
          </Badge>
        ) : null}
      </div>
      {stage === "pool" ? (
        <Note>Graduated: the curve closed and its reserve opened this coin&rsquo;s pool, where it trades now. The pool&rsquo;s liquidity is locked for good.</Note>
      ) : (
        <div>
          <div className="flex items-baseline justify-between text-[12.5px]">
            <span className="text-text-2">Graduation</span>
            <span className="num text-text-2">
              {usdc(Number(c.math.reserve) / 1e6)} of {usdc(Number(GRADUATION_RESERVE) / 1e6)} USDC
            </span>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} aria-label="Graduation progress">
            <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${Math.max(progress * 100, progress > 0 ? 2 : 0)}%` }} />
          </div>
        </div>
      )}
      {stage === "graduating" ? <Note>The curve is full and graduates into its pool with the next keeper round. Trading resumes there.</Note> : null}
      <Segmented
        label="Buy or sell"
        value={mode}
        onChange={(m) => {
          setMode(m);
          setText("");
          tx.reset();
        }}
        options={[
          { value: "buy", label: "Buy" },
          { value: "sell", label: "Sell" },
        ]}
      />
      <AmountField
        label={mode === "buy" ? "You pay" : "Coins to sell"}
        unit={mode === "buy" ? "USDC" : "coins"}
        value={text}
        onChange={setText}
        balance={account.authenticated ? (mode === "buy" ? (balance.data?.raw ?? null) : held) : undefined}
        decimals={mode === "buy" ? USDC_DECIMALS : COIN_DECIMALS}
        error={error}
        testId="coin-amount"
      />
      <div className="flex flex-col gap-2 rounded-xl border border-line px-3.5 py-3">
        <Row
          label={mode === "buy" ? "Coins you get" : "You receive"}
          value={out !== undefined ? (mode === "buy" ? tokenAmount(out, COIN_DECIMALS) : `${usdc(Number(out) / 1e6)} USDC`) : estimate !== null ? `About ${mode === "buy" ? tokenAmount(BigInt(Math.floor(estimate)), COIN_DECIMALS) : `${usdc(estimate)} USDC`}` : "-"}
        />
        <Row label="Fee" value={q ? `${usdc(Number(q.fee) / 1e6)} USDC (${FEE_PCT}%)` : `${FEE_PCT}%`} tone="muted" />
        <Row label="Price impact" value={amount && q ? `${(impact * 100).toFixed(2)}%` : "-"} tone={impact > 0.05 ? "warn" : "muted"} />
        <Row label="Slippage limit" value="1%" tone="muted" />
      </div>
      <SubmitButton tone={mode === "buy" ? "primary" : "secondary"} disabled={!amount || out === undefined || out === 0n || Boolean(error) || stage === "graduating"} loading={tx.busy} onClick={() => void submit()} testId="coin-submit">
        {mode === "buy" ? "Buy coins" : "Sell coins"}
      </SubmitButton>
      <TxStatus tx={tx} filledLabel={mode === "buy" ? "Bought" : "Sold"} testId="coin-tx" />
      {account.authenticated && held > 0n ? (
        <p className="num text-[12.5px] text-text-2">
          You hold {tokenAmount(held, COIN_DECIMALS)} coins, about {usdc((Number(held) / 1e6) * spot)} USDC at the current price.
        </p>
      ) : null}
      <Note>Trend coins are the riskiest thing on Tredio: their price is set only by buyers and sellers. The attention floor limits how low the curve can price them, not what you get back.</Note>
    </div>
  );
}
