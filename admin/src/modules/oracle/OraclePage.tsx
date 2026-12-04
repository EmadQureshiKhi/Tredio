"use client";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, KeyRound, RefreshCw } from "lucide-react";
import { Button } from "@/src/components/ui/Button";
import { Notice } from "@/src/components/ui/Notice";
import { api } from "@/src/lib/api";
import { explorerUrl } from "@/src/lib/config";
import { formatAge, formatNumber, shortAddress, useNow } from "@/src/lib/format";
import { AddressLink } from "@/src/modules/system/ChainSection";
import { Tile } from "@/src/modules/system/LunarcrushSection";
import { Age, Chip, Section } from "@/src/modules/system/parts";
import { type Column, SortableTable } from "@/src/modules/system/Table";
import type { LoggedListing, LoggedReport, OracleLogView } from "@/src/types/admin";

const ORACLE_KEY = ["admin", "oracle"] as const;
/** Reports land every few minutes; the backend caches its read for 20 seconds. */
const REFRESH_MS = 30_000;

const ms = (sec: number | null) => (sec === null ? null : sec * 1000);

function TxLink({ signature }: { signature: string }) {
  return (
    <a href={explorerUrl("tx", signature)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs text-fg underline-offset-2 hover:underline" title={signature}>
      {shortAddress(signature)}
      <ExternalLink size={11} aria-hidden className="text-subtle" />
    </a>
  );
}

/** Which members signed: their numbers in the signer set, each marked, plus any signature that did not verify. */
function Signers({ signed, set, invalid }: { signed: string[]; set: string[]; invalid: number }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1" aria-label={`${signed.length} of ${set.length} signers`}>
      {set.map((s, i) => {
        const on = signed.includes(s);
        return (
          <span
            key={s}
            title={`Signer ${i + 1}: ${s}${on ? "" : " (did not sign)"}`}
            className={`inline-flex size-5 items-center justify-center rounded text-[11px] font-medium tabular-nums ${on ? "bg-accent-soft text-accent" : "bg-raised text-subtle"}`}
          >
            {i + 1}
          </span>
        );
      })}
      {invalid > 0 ? <Chip tone="bad">{invalid} invalid</Chip> : null}
    </span>
  );
}

const verdict = (ok: boolean) => (ok ? <Chip tone="ok">Verified</Chip> : <Chip tone="bad">Fails the check</Chip>);

function SignerSet({ v }: { v: OracleLogView }) {
  const counts = new Map<string, number>();
  for (const r of v.reports) for (const s of r.signers) counts.set(s, (counts.get(s) ?? 0) + 1);
  return (
    <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface shadow-card" data-testid="signer-set">
      {v.signers.map((s, i) => (
        <li key={s} className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5" data-testid="signer">
          <span className="flex min-w-0 items-center gap-3">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <KeyRound size={14} aria-hidden />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-medium text-fg">Signer {i + 1}</span>
              <AddressLink address={s} />
            </span>
          </span>
          <span className="shrink-0 text-right text-xs tabular-nums text-muted">
            signed {counts.get(s) ?? 0} of the last {v.reports.length}
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function OraclePage() {
  const now = useNow(1000);
  const q = useQuery({ queryKey: ORACLE_KEY, queryFn: api.oracle, refetchInterval: REFRESH_MS });
  const v = q.data;

  const reportColumns: Column<LoggedReport>[] = [
    { key: "time", label: "Landed", className: "w-28", render: (r) => <Age at={ms(r.blockTime)} now={now} />, sort: (r) => r.blockTime },
    { key: "run", label: "Run", className: "w-36", render: (r) => <span className="font-mono text-xs tabular-nums">{r.runId}</span>, sort: (r) => Number(r.runId) },
    {
      key: "updates",
      label: "Updates",
      render: (r) => (
        <span className="text-xs text-muted">
          {r.updates
            .slice(0, 4)
            .map((u) => `#${u.number} ${u.index.toFixed(2)}`)
            .join(", ")}
          {r.updates.length > 4 ? `, and ${r.updates.length - 4} more` : ""}
        </span>
      ),
      sort: (r) => r.updates.length,
    },
    { key: "signers", label: "Signers", className: "w-36", render: (r) => <Signers signed={r.signers} set={v?.signers ?? []} invalid={r.invalid} /> },
    { key: "check", label: "Check", className: "w-32", render: (r) => verdict(r.ok), sort: (r) => (r.ok ? 1 : 0) },
    { key: "tx", label: "Transaction", align: "right", className: "w-32", render: (r) => <TxLink signature={r.signature} /> },
  ];
  const listingColumns: Column<LoggedListing>[] = [
    { key: "time", label: "Landed", className: "w-28", render: (r) => <Age at={ms(r.blockTime)} now={now} />, sort: (r) => r.blockTime },
    {
      key: "trend",
      label: "Trend",
      render: (r) => (
        <span className="min-w-0">
          <span className="block font-mono text-xs text-fg [overflow-wrap:anywhere]">{r.identifier}</span>
          <span className="text-xs text-subtle">
            #{r.number} in slot {r.slot}, opened at {r.index.toFixed(2)}
          </span>
        </span>
      ),
      sort: (r) => r.number,
    },
    { key: "signers", label: "Signers", className: "w-36", render: (r) => <Signers signed={r.signers} set={v?.signers ?? []} invalid={r.invalid} /> },
    { key: "check", label: "Check", className: "w-32", render: (r) => verdict(r.ok), sort: (r) => (r.ok ? 1 : 0) },
    { key: "tx", label: "Transaction", align: "right", className: "w-32", render: (r) => <TxLink signature={r.signature} /> },
  ];

  const failing = v ? [...v.reports, ...v.listings].filter((r) => !r.ok).length : 0;
  const newest = v?.reports[0]?.blockTime ?? null;

  return (
    <div data-testid="oracle-page">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-fg">Oracle</h1>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-muted">
            The keys the registry trusts, read from the chain, and the newest reports and listings it accepted. Every Ed25519 signature is checked here again over the exact bytes the registry received.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {q.dataUpdatedAt > 0 ? <span className="text-xs text-subtle">Updated {formatAge(q.dataUpdatedAt, now)}</span> : null}
          <Button size="sm" icon={<RefreshCw size={14} className={q.isFetching ? "animate-spin" : ""} aria-hidden />} onClick={() => void q.refetch()} disabled={q.isFetching}>
            Refresh
          </Button>
        </div>
      </div>

      {q.isPending ? (
        <div className="mt-6 space-y-3" aria-busy aria-label="Loading the oracle's reports">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="h-[4.6rem] animate-pulse rounded-xl border border-line bg-surface" />
            ))}
          </div>
          <div className="h-72 animate-pulse rounded-xl border border-line bg-surface" />
        </div>
      ) : !v ? (
        <div className="mt-6">
          <Notice tone="bad" title="Could not read the oracle's reports" action={<Button size="sm" onClick={() => void q.refetch()} loading={q.isFetching}>Try again</Button>}>
            {q.error?.message}
          </Notice>
        </div>
      ) : (
        <>
          <div className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="oracle-tiles">
            <Tile label="Threshold" value={`${v.threshold} of ${v.signers.length}`} hint="distinct signers per report" />
            <Tile label="Last report" value={newest !== null ? formatAge(newest * 1000, now) : "none found"} hint={`run ${v.lastRunId}`} />
            <Tile label="Checked" value={`${formatNumber(v.reports.length)} ${v.reports.length === 1 ? "report" : "reports"}`} hint={`${formatNumber(v.listings.length)} ${v.listings.length === 1 ? "listing" : "listings"}, ${formatNumber(v.scanned)} txs`} />
            <Tile label="Failing the check" value={formatNumber(failing)} tone={failing > 0 ? "bad" : "ok"} hint={failing > 0 ? "see the rows marked below" : "every signature verifies"} />
          </div>

          <Section id="signers" title="Signer set" description="As the registry holds it on chain. A report counts only with the threshold of distinct members' signatures over its exact bytes.">
            <SignerSet v={v} />
          </Section>

          <Section id="reports" title="Reports" description="Index updates the registry accepted, newest first. Perps fill at them and Up/Down rounds settle on them.">
            <SortableTable
              label="Reports"
              testId="reports-table"
              rowTestId="report-row"
              columns={reportColumns}
              rows={v.reports}
              rowKey={(r) => r.signature}
              initialSort={{ key: "time", dir: "desc" }}
              stackBelow="lg"
              empty="No reports among the registry's recent transactions."
              mobile={(r) => (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-3">
                    <Age at={ms(r.blockTime)} now={now} />
                    {verdict(r.ok)}
                  </div>
                  <p className="text-xs text-muted">
                    Run <span className="font-mono">{r.runId}</span>, {r.updates.length} {r.updates.length === 1 ? "update" : "updates"}
                  </p>
                  <div className="flex items-center justify-between gap-3">
                    <Signers signed={r.signers} set={v.signers} invalid={r.invalid} />
                    <TxLink signature={r.signature} />
                  </div>
                </div>
              )}
            />
          </Section>

          <Section id="listings" title="Listings" description="Trends the oracle listed into a registry slot, with the index they opened at.">
            <SortableTable
              label="Listings"
              testId="listings-table"
              rowTestId="listing-row"
              columns={listingColumns}
              rows={v.listings}
              rowKey={(r) => r.signature}
              initialSort={{ key: "time", dir: "desc" }}
              stackBelow="lg"
              empty="No listings among the registry's recent transactions."
              mobile={(r) => (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 font-mono text-xs text-fg [overflow-wrap:anywhere]">{r.identifier}</span>
                    {verdict(r.ok)}
                  </div>
                  <p className="text-xs text-muted">
                    #{r.number} in slot {r.slot}, opened at {r.index.toFixed(2)}, <Age at={ms(r.blockTime)} now={now} />
                  </p>
                  <div className="flex items-center justify-between gap-3">
                    <Signers signed={r.signers} set={v.signers} invalid={r.invalid} />
                    <TxLink signature={r.signature} />
                  </div>
                </div>
              )}
            />
          </Section>
        </>
      )}
    </div>
  );
}
