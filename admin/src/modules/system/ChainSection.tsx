"use client";
import { Boxes, Database } from "lucide-react";
import { explorerUrl } from "@/src/lib/config";
import { formatNumber, formatSol, shortAddress } from "@/src/lib/format";
import { Card, Row, Rows } from "@/src/modules/operations/parts";
import type { SystemReport, WalletRow } from "@/src/types/admin";
import { Age, StateChip } from "./parts";

const secs = (s: number) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);

/** An address on the Solana Explorer, cut in the middle. */
export function AddressLink({ address, label }: { address: string; label?: string }) {
  return (
    <a href={explorerUrl("address", address)} target="_blank" rel="noreferrer" className="break-all font-mono text-xs text-fg underline-offset-2 hover:underline" title={address}>
      {label ?? shortAddress(address)}
    </a>
  );
}

/** The newest slot the backend reads and the indexer's progress behind it. */
export function ChainSection({ r, now }: { r: SystemReport; now: number }) {
  const c = r.chain;
  const ix = r.indexer;
  return (
    <>
      <Card icon={<Boxes size={16} aria-hidden />} title={`Solana ${c.cluster}`} status={<StateChip state={c.ok ? (c.ageSec !== null && c.ageSec > 30 ? "degraded" : "up") : "down"} />} data-testid="chain-card">
        <Rows>
          <Row label="Slot">{c.slot !== null ? `#${formatNumber(c.slot)}` : "?"}</Row>
          <Row label="Slot time">
            <Age at={c.slotAt} now={now} />
          </Row>
        </Rows>
        {c.error ? <p className="mt-2 [overflow-wrap:anywhere] font-mono text-xs text-bad">{c.error}</p> : null}
      </Card>
      <Card
        icon={<Database size={16} aria-hidden />}
        title="Indexer"
        status={<StateChip state={!ix.configured ? "off" : ix.error ? "down" : (ix.lagSec ?? 0) > 600 ? "down" : (ix.lagSec ?? 0) > 60 ? "degraded" : "up"} />}
        data-testid="indexer-card"
      >
        {ix.configured ? (
          <Rows>
            <Row label="Slot">{ix.syncedSlot !== null ? `#${formatNumber(ix.syncedSlot)}` : "?"}</Row>
            <Row label="Behind">{ix.lagSlots !== null ? `${formatNumber(ix.lagSlots)} slots${ix.lagSec !== null ? `, ${secs(ix.lagSec)}` : ""}` : "?"}</Row>
            <Row label="Events">
              {ix.eventsProcessed !== null ? formatNumber(ix.eventsProcessed) : "?"}
              {ix.eventsPerMin !== null ? <span className="block text-xs text-subtle">{ix.eventsPerMin} a minute</span> : null}
            </Row>
          </Rows>
        ) : (
          <p className="text-sm text-muted">Not configured: the backend has no INDEXER_DATABASE_URL.</p>
        )}
        {ix.configured && ix.error ? <p className="mt-2 [overflow-wrap:anywhere] font-mono text-xs text-bad">{ix.error}</p> : null}
      </Card>
    </>
  );
}

/** Whether a key holds less SOL than its minimum. */
export const belowMinimum = ({ sol, min }: Pick<WalletRow, "sol" | "min">) => sol !== null && min !== null && sol < min;

/** Every key a service sends from, with the SOL it holds for fees and rent. */
export function WalletsSection({ wallets }: { wallets: SystemReport["wallets"] }) {
  return (
    <div className="rounded-xl border border-line bg-surface">
      <table className="w-full text-sm" data-testid="wallets-table">
        <thead>
          <tr className="border-b border-line text-left text-[11px] uppercase tracking-wide text-subtle">
            <th className="px-3 py-2 font-medium">Key</th>
            <th className="px-3 py-2 text-right font-medium">Balance</th>
            <th className="px-3 py-2 text-right font-medium">Minimum</th>
          </tr>
        </thead>
        <tbody>
          {wallets.rows.map((w) => (
            <tr key={`${w.name}:${w.address}`} className="border-b border-line last:border-0" data-testid="wallet-row">
              <td className="min-w-0 px-3 py-2">
                <span className="block [overflow-wrap:anywhere] text-fg">{w.name}</span>
                <AddressLink address={w.address} />
              </td>
              <td className={`whitespace-nowrap px-3 py-2 text-right tabular-nums ${belowMinimum(w) ? "font-medium text-bad" : "text-fg"}`}>{formatSol(w["sol"])}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-muted">{w.min !== null ? formatSol(w.min) : "-"}</td>
            </tr>
          ))}
          {wallets.rows.length === 0 ? (
            <tr>
              <td colSpan={3} className="px-3 py-6 text-center text-sm text-muted">
                No service reports a key yet.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
