"use client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "@/src/components/ui/Button";
import { Dialog } from "@/src/components/ui/Dialog";
import { inputClass } from "@/src/components/ui/Field";
import { Notice } from "@/src/components/ui/Notice";
import { api } from "@/src/lib/api";
import type { BoardTrend } from "@/src/types/admin";

/**
 * Links a live trend to a market on Phoenix (perpetuals on Solana mainnet), whose price the trend's
 * page then shows beside its attention index, read only. Crypto, equity, commodity and currency
 * trends match by ticker on their own; people and topics are linked here, or set to no market.
 */
export function MarketDialog({ row, onClose, onSaved }: { row: BoardTrend | null; onClose: () => void; onSaved: (title: string) => void }) {
  const selectId = useId();
  const view = useQuery({ queryKey: ["admin", "market", row?.base], enabled: row !== null, queryFn: () => api.market(row!.base), staleTime: 60_000 });
  // What the admin picked; until then the current link, or the first suggestion. The page keys this
  // dialog by trend, so a pick stays with the trend it was made for.
  const [picked, setChoice] = useState<string | null>(null);
  const d = view.data;
  const choice = picked ?? d?.symbol ?? d?.suggestions[0] ?? "";
  const save = useMutation({
    mutationFn: (symbol: string | null) => api.setMarket(row!.base, symbol),
    onSuccess: (r) => {
      onSaved(r.symbol ? `${row?.displayName ?? row?.base} shows ${r.symbol} on Phoenix${r.linkedBy === "ticker" ? ", by its ticker" : ""}` : `${row?.displayName ?? row?.base} shows no market`);
      onClose();
    },
  });
  const name = (symbol: string) => d?.markets.find((m) => m.symbol === symbol)?.name ?? symbol;
  return (
    <Dialog
      open={row !== null}
      onClose={onClose}
      locked={save.isPending}
      title={`Price context for ${row?.displayName ?? row?.base ?? ""}`}
      description="The trend's page shows this Phoenix market's price, funding and open interest beside the attention index. Read only: Tredio never trades on Phoenix."
      footer={
        <>
          {d?.auto ? (
            <Button variant="ghost" onClick={() => save.mutate("auto")} disabled={save.isPending} data-testid="market-auto">
              Use its ticker ({d.auto})
            </Button>
          ) : null}
          <Button variant="ghost" onClick={() => save.mutate(null)} disabled={save.isPending} data-testid="market-none">
            No market
          </Button>
          <Button variant="primary" loading={save.isPending} disabled={!choice || !d} onClick={() => save.mutate(choice)} data-testid="market-save">
            Link {choice || "a market"}
          </Button>
        </>
      }
    >
      {view.isLoading ? <p className="text-sm text-muted">Reading Phoenix&rsquo;s markets&hellip;</p> : null}
      {view.error ? <Notice tone="bad" title="Could not read Phoenix's markets">{view.error instanceof Error ? view.error.message : String(view.error)}</Notice> : null}
      {save.error ? <Notice tone="bad" title="Could not save">{save.error instanceof Error ? save.error.message : String(save.error)}</Notice> : null}
      {d ? (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-fg" data-testid="market-current">
            Now:{" "}
            {d.symbol ? (
              <>
                <span className="font-mono">{d.symbol}</span> ({name(d.symbol)}), {d.linkedBy === "admin" ? "linked by an admin" : "matched by its ticker"}
              </>
            ) : (
              "no market"
            )}
          </p>
          {d.suggestions.length ? (
            <div className="flex flex-col gap-1.5">
              <p className="text-[13px] font-medium text-fg">Named in the trend&rsquo;s words</p>
              <div className="flex flex-wrap gap-2">
                {d.suggestions.map((s) => (
                  <Button key={s} size="sm" variant={choice === s ? "primary" : "secondary"} onClick={() => setChoice(s)} data-testid="market-suggestion">
                    {s} <span className="text-muted">{name(s)}</span>
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <label htmlFor={selectId} className="text-[13px] font-medium text-fg">
              Any Phoenix market ({d.markets.length})
            </label>
            <select id={selectId} value={choice} onChange={(e) => setChoice(e.target.value)} className={inputClass(false, "h-9")} data-testid="market-select">
              <option value="">Choose a market</option>
              {d.markets.map((m) => (
                <option key={m.symbol} value={m.symbol}>
                  {m.symbol}, {m.name}
                  {m.assetClass ? ` (${m.assetClass})` : ""}
                </option>
              ))}
            </select>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
