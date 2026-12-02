"use client";
import { sha256 } from "@noble/hashes/sha2.js";
import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button, ErrorNote, Row, Sheet, Skeleton } from "@/components/ui";
import { reviews } from "@/lib/api";
import { shortAddress } from "@/lib/format";
import { hexEncode, utf8 } from "@/lib/solana/encoding";
import { copyText } from "@/lib/toast";

/**
 * "Reviewed": an AI model reviewed this listing before it listed. The listing records SHA-256 of
 * the exact request sent and response received on chain, in the trend's account; this fetches
 * both bodies from the API and hashes them here, so anyone can see they match what the chain holds.
 */
export function ReviewChip({ requestHash, responseHash }: { requestHash: string; responseHash: string }) {
  const [open, setOpen] = useState(false);
  const review = useQuery({ queryKey: ["review", responseHash], queryFn: () => reviews.get(responseHash), enabled: open, staleTime: Infinity, retry: 1 });
  const r = review.data;
  const matches = r ? hexEncode(sha256(utf8(r.request))) === requestHash.toLowerCase() && hexEncode(sha256(utf8(r.response))) === responseHash.toLowerCase() : null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-full border border-transparent bg-up-soft px-2.5 font-strong text-[11.5px] tracking-[0.01em] text-up transition-[filter] hover:brightness-95"
        data-testid="review-verified"
      >
        <ShieldCheck className="size-3" aria-hidden />
        Reviewed
      </button>
      <Sheet open={open} onOpenChange={setOpen} title="AI review" description="An AI model reviewed this listing. The chain holds SHA-256 of the exact request and response, so the bodies below can be checked against it." testId="review-sheet">
        <div className="flex flex-col gap-4">
          {review.isLoading ? (
            <Skeleton className="h-48 rounded-2xl" />
          ) : review.error ? (
            <ErrorNote message="The review could not load." onRetry={() => void review.refetch()} />
          ) : r ? (
            <>
              <div className="flex flex-col gap-2 rounded-xl border border-line px-3.5 py-3">
                <Row label="Model" value={r.model} />
                <Row label="Provider" value={r.provider} tone="muted" />
                <Row label="Reviewed" value={new Date(r.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} tone="muted" />
                <Row label="Request hash" value={shortAddress(requestHash)} tone="muted" />
                <Row label="Response hash" value={shortAddress(responseHash)} tone="muted" />
                <Row label="Hashes match the chain" value={matches ? "Yes, checked here" : "No"} tone={matches ? "up" : "down"} />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button tone="secondary" size="sm" onClick={() => void copyText(r.request, "Request copied")}>
                  Copy request
                </Button>
                <Button tone="secondary" size="sm" onClick={() => void copyText(r.response, "Response copied")}>
                  Copy response
                </Button>
              </div>
            </>
          ) : null}
        </div>
      </Sheet>
    </>
  );
}
