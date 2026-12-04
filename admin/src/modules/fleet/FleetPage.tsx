"use client";
import { useQuery } from "@tanstack/react-query";
import { HandCoins, RefreshCw } from "lucide-react";
import { Button } from "@/src/components/ui/Button";
import { Notice } from "@/src/components/ui/Notice";
import { api } from "@/src/lib/api";
import { formatAge, formatSol, useNow } from "@/src/lib/format";
import { Card, Row, Rows } from "@/src/modules/operations/parts";
import { AddressLink, belowMinimum, WalletsSection } from "@/src/modules/system/ChainSection";
import { SYSTEM_KEY, Tile } from "@/src/modules/system/LunarcrushSection";
import { Age, Section, StateChip } from "@/src/modules/system/parts";
import type { Fact, ServiceReport } from "@/src/types/admin";

const TONE: Record<NonNullable<Fact["tone"]>, string> = { ok: "text-fg", warn: "text-warn", bad: "font-medium text-bad", neutral: "text-fg" };

/** The sponsor's own report: its key, and what it spent against its budgets (facts from its /health). */
function SponsorCard({ s, now }: { s: ServiceReport | undefined; now: number }) {
  if (!s) {
    return (
      <Notice tone="warn" title="The sponsor is not in the backend's service list">
        Add <span className="font-mono">sponsor=&lt;its /health URL&gt;</span> to the backend&rsquo;s STATUS_SERVICES to see its budget here.
      </Notice>
    );
  }
  const key = s.wallets[0];
  return (
    <Card icon={<HandCoins size={16} aria-hidden />} title="Sponsor" status={<StateChip state={s.state} />} data-testid="sponsor-card">
      <Rows>
        {key ? (
          <Row label="Fee payer">
            <AddressLink address={key.address} />
            <span className={`block text-xs ${belowMinimum(key) ? "text-bad" : "text-subtle"}`}>
              {formatSol(key["sol"])}
              {key.min !== null ? `, minimum ${formatSol(key.min)}` : ""}
            </span>
          </Row>
        ) : null}
        {s.facts.map((f) => (
          <Row key={f.label} label={f.label}>
            {f.at !== undefined ? <Age at={f.at} now={now} /> : <span className={TONE[f.tone ?? "neutral"]}>{f.value}</span>}
          </Row>
        ))}
        <Row label="Answered">
          <Age at={s.lastSuccessAt} now={now} />
        </Row>
      </Rows>
      {s.alerts.length > 0 ? <p className="mt-2 text-xs text-bad">{s.alerts.join("; ")}</p> : null}
      {s.lastError ? <p className="mt-2 [overflow-wrap:anywhere] font-mono text-xs text-bad">{s.lastError}</p> : null}
    </Card>
  );
}

export default function FleetPage() {
  const now = useNow(1000);
  const q = useQuery({ queryKey: SYSTEM_KEY, queryFn: api.system, refetchInterval: 20_000 });
  const r = q.data;
  const rows = r?.wallets.rows ?? [];
  const low = rows.filter(belowMinimum);
  const total = rows.reduce((a, { sol }) => a + (sol ?? 0), 0);
  const sponsor = r?.services.find((s) => s.name === "sponsor");
  const spent = sponsor?.facts.find((f) => f.label === "Spent today");

  return (
    <div data-testid="fleet-page">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-fg">Fleet</h1>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-muted">
            The keys Tredio&rsquo;s services send from, with the SOL each holds for fees and rent, and the sponsor that pays for people&rsquo;s transactions. People never need SOL; these keys do.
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
        <div className="mt-6 h-72 animate-pulse rounded-xl border border-line bg-surface" aria-busy aria-label="Loading the fleet" />
      ) : !r ? (
        <div className="mt-6">
          <Notice tone="bad" title="Could not load the fleet" action={<Button size="sm" onClick={() => void q.refetch()} loading={q.isFetching}>Try again</Button>}>
            {q.error?.message}
          </Notice>
        </div>
      ) : (
        <>
          <div className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="fleet-tiles">
            <Tile label="Keys" value={String(rows.length)} hint="reported by the services" />
            <Tile label="Under their minimum" value={String(low.length)} tone={low.length > 0 ? "bad" : "ok"} hint={low[0] ? `${low[0].name}: ${formatSol(low[0]["sol"])}` : "all funded"} />
            <Tile label="SOL across the fleet" value={formatSol(total)} />
            <Tile label="Sponsor spent today" value={spent?.value?.split(" of ")[0] ?? "?"} hint={spent?.value?.includes(" of ") ? `of ${spent.value.split(" of ")[1]}` : undefined} tone={spent?.tone === "bad" ? "bad" : spent?.tone === "warn" ? "warn" : undefined} />
          </div>

          {low.length > 0 ? (
            <div className="mt-3">
              <Notice tone="bad" title={`${low.length} ${low.length === 1 ? "key is" : "keys are"} under the minimum`}>
                Send SOL from the deployer to {low.map((w) => w.name).join(", ")}; a service whose key runs dry stops sending.
              </Notice>
            </div>
          ) : null}

          <Section id="sponsor" title="Sponsor budget" description="What the sponsor spent on fees and rent against its hourly and daily budgets, and its per-signer limits.">
            <div className="max-w-xl">
              <SponsorCard s={sponsor} now={now} />
            </div>
          </Section>

          <Section id="keys" title="Keys" description="Every key a service reports in its health, with its balance and the minimum under which the service reports itself unhealthy.">
            <WalletsSection wallets={r.wallets} />
          </Section>
        </>
      )}
    </div>
  );
}
