"use client";
import { useMutation } from "@tanstack/react-query";
import { Link2, Sparkles } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Badge, Button, ErrorNote, Field, Sheet, Skeleton } from "@/components/ui";
import { BalanceTile, FaucetCard, WalletDepositCard } from "@/features/deposit/funding";
import { useAccount } from "@/lib/account/AccountProvider";
import { ApiSignIn } from "@/lib/account/ApiSignIn";
import { ApiError, type LinkResult, links } from "@/lib/api";
import { useSheets } from "@/lib/sheets";
import { WaitlistSheet } from "@/features/waitlist/Waitlist";

/** The panels any screen can open: add funds, propose a trend from a link, and the Mainnet waitlist. */
export default function GlobalSheets() {
  const { current, close } = useSheets();
  return (
    <>
      <DepositSheet open={current === "deposit"} onOpenChange={(o) => !o && close()} />
      <ProposeSheet open={current === "propose"} onOpenChange={(o) => !o && close()} />
      <WaitlistSheet open={current === "waitlist"} onOpenChange={(o) => !o && close()} />
    </>
  );
}

function DepositSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const account = useAccount();
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title="Add funds" description="Tredio settles everything in USDC, held for your account by the Tredio program on Solana." testId="deposit-sheet">
      <div className="flex flex-col gap-5">
        <BalanceTile />
        {account.status === "loading" ? (
          <Skeleton className="h-40 rounded-2xl" />
        ) : !account.authenticated ? (
          <Button block size="lg" onClick={account.login}>
            Sign in to add funds
          </Button>
        ) : (
          <>
            <FaucetCard />
            <WalletDepositCard />
            <Link href="/deposit" className="self-center font-strong text-[13.5px] text-primary underline-offset-4 hover:underline" onClick={() => onOpenChange(false)}>
              More ways in and out
            </Link>
          </>
        )}
      </div>
    </Sheet>
  );
}

function ProposeSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const account = useAccount();
  const [url, setUrl] = useState("");
  const [result, setResult] = useState<LinkResult | null>(null);
  const propose = useMutation({
    mutationFn: () => links.propose(url.trim()),
    onSuccess: (r) => setResult(r),
  });
  const reset = () => {
    setUrl("");
    setResult(null);
    propose.reset();
  };
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setTimeout(reset, 250);
      }}
      busy={propose.isPending}
      title="Propose a trend"
      description="Paste a link to what everyone is talking about. If it becomes a market, you earn a share of its fees as its first curator."
      testId="propose-sheet"
    >
      {account.status === "loading" ? (
        <Skeleton className="h-40 rounded-2xl" />
      ) : !account.authenticated ? (
        <Button block size="lg" onClick={account.login}>
          Sign in to propose
        </Button>
      ) : !account.backendReady ? (
        <ApiSignIn purpose="so the proposal is credited to this account" />
      ) : result ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2 rounded-2xl border border-line bg-surface-2 p-4">
            <div className="flex items-center gap-2">
              <Sparkles className="size-[18px] text-primary" aria-hidden />
              <p className="font-strong text-[15px] text-text">{result.displayName ?? "Proposal received"}</p>
            </div>
            {result.identifier ? <p className="font-mono text-[12px] text-text-3">{result.identifier}</p> : null}
            {result.summary ? <p className="text-[13.5px] leading-5 text-text-2">{result.summary}</p> : null}
            <div className="flex flex-wrap gap-1.5 pt-1">
              <Badge tone={result.status === "approved" || result.status === "live" ? "up" : result.status === "pending" ? "warn" : "down"}>
                {result.status === "approved" ? "Approved: measuring attention" : result.status === "live" ? "Already live" : result.status === "pending" ? "Waiting for review" : result.status === "failed" ? "Could not read the link" : "Not listed"}
              </Badge>
              {result.firstSurfacer ? <Badge tone="primary">You are the first curator</Badge> : null}
            </div>
            <p className="text-[12.5px] leading-5 text-text-3">{result.reason}</p>
          </div>
          <Button tone="secondary" block onClick={reset}>
            Propose another
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) propose.mutate();
          }}
        >
          <Field label="Link" placeholder="https://x.com/... or any news article" value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" autoComplete="off" />
          <ul className="flex flex-col gap-1.5 text-[12.5px] leading-5 text-text-3">
            <li className="flex gap-2">
              <Link2 className="mt-0.5 size-3.5 shrink-0" aria-hidden /> Posts on X, YouTube, TikTok and Reddit, Wikipedia articles and news pages.
            </li>
            <li className="flex gap-2">
              <Sparkles className="mt-0.5 size-3.5 shrink-0" aria-hidden /> Tredio&rsquo;s AI names the topic, checks it against market policy and approves it automatically, and the oracle measures its attention before it lists.
            </li>
          </ul>
          <Button type="submit" size="lg" block loading={propose.isPending} disabled={!url.trim()}>
            Propose
          </Button>
          {propose.error ? <ErrorNote message={propose.error instanceof ApiError ? propose.error.message : "The proposal failed."} /> : null}
        </form>
      )}
    </Sheet>
  );
}
