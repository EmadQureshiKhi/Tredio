"use client";
import { Notice } from "@/src/components/ui/Notice";
import { formatNumber } from "@/src/lib/format";
import type { LunarcrushReport, RoutesReport } from "@/src/types/admin";
import { Age, Chip, ErrorText, Meter } from "./parts";

export const SYSTEM_KEY = ["admin", "system"] as const;

/** 8 KB, 4.2 MB, 300 MB. */
const size = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.round(bytes / 1024).toLocaleString("en-US")} KB` : `${(bytes / 1024 / 1024).toLocaleString("en-US", { maximumFractionDigits: bytes < 10 * 1024 * 1024 ? 1 : 0 })} MB`;

const hours = (sec: number) => `${Math.round((sec / 3600) * 10) / 10} h`;

/** LunarCrush's allowance as the backend last read it: calls left, the reserve, rests and topics sitting out. Nothing here makes a call. */
export function LunarcrushSection({ lunarcrush, now }: { lunarcrush: LunarcrushReport; now: number }) {
  const s = lunarcrush.status;
  if (!lunarcrush.configured || !s) {
    return (
      <Notice tone="info" title="No LunarCrush key is configured">
        Set LUNARCRUSH_API_KEYS on the backend (and on the signer hosts, so they count LunarCrush readings again) to measure social attention across X, YouTube, TikTok, Reddit, Instagram and news.
      </Notice>
    );
  }
  const used = s.remaining !== null && s.dayLimit !== null ? Math.max(0, s.dayLimit - s.remaining) : null;
  // Keys not asked since the backend started have no count yet; the total leaves them out.
  const unread = (s.keys ?? []).filter((k) => k.remaining === null && !k.out).length;
  const pct = used !== null && s.dayLimit ? (used / s.dayLimit) * 100 : 0;
  const current = s.lastError !== null && (s.lastOkAt === null || s.resting !== null);
  return (
    <div data-testid="lunarcrush">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Tile
          label="Calls left"
          value={s.remaining !== null ? formatNumber(s.remaining) : "not read yet"}
          hint={`${unread > 0 ? `plus ${unread} ${unread === 1 ? "key" : "keys"} not read since the backend started; ` : ""}${formatNumber(s.reserve)} kept for the signers and the radar; a free account's calls do not refill`}
          tone={s.remaining !== null && s.remaining <= s.reserve ? "warn" : undefined}
        />
        <Tile label="Since the backend started" value={formatNumber(s.calls.ok)} hint={`${formatNumber(s.calls.refused)} refused, ${formatNumber(s.calls.failed)} failed`} />
        <Tile label="Refresh" value={hours(lunarcrush.refreshSec)} hint={`live trends; candidates every ${hours(lunarcrush.candidateRefreshSec)}`} />
        <Tile label="Day resets" value={s.resetAt ? <Age at={s.resetAt} now={now} /> : "not read yet"} />
      </div>
      {used !== null && s.dayLimit ? (
        <div className="mt-3 max-w-md">
          <Meter pct={pct} tone={pct >= 100 ? "bad" : s.remaining !== null && s.remaining <= s.reserve ? "warn" : "accent"} label="LunarCrush calls used today" />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2 text-[13px] text-muted">
        {s.resting ? (
          <>
            <Chip tone="warn">Resting</Chip>
            <span className="[overflow-wrap:anywhere]">
              {s.resting.reason}, back <Age at={s.resting.until} now={now} />
            </span>
          </>
        ) : (
          <>
            <Chip tone="ok">Asking</Chip>
            <span>
              Last answer <Age at={s.lastOkAt} now={now} />
            </span>
          </>
        )}
      </div>
      {s.keys && s.keys.length > 0 ? (
        <ul className="mt-3 grid gap-2 sm:grid-cols-2" aria-label="LunarCrush keys" data-testid="lunarcrush-keys">
          {s.keys.map((k) => (
            <li key={k.key} className="flex items-baseline justify-between gap-3 rounded-lg border border-line bg-surface px-3 py-2 text-[13px]">
              <span className="font-mono text-xs text-fg">{k.key}</span>
              <span className="min-w-0 text-right text-muted [overflow-wrap:anywhere]">
                {k.out ? (
                  <span className="text-warn">
                    {k.out.reason}, back <Age at={k.out.until} now={now} />
                  </span>
                ) : k.remaining !== null ? (
                  <span className="tabular-nums">{formatNumber(k.remaining)} left</span>
                ) : (
                  "not used yet"
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {s.lastError ? (
        <div className="mt-2">
          <ErrorText current={current}>{s.lastError}</ErrorText>
        </div>
      ) : null}
      {s.locked.length > 0 || s.noData.length > 0 ? (
        <ul className="mt-3 space-y-1 text-[13px] text-muted" data-testid="lunarcrush-topics">
          {s.locked.map((t) => (
            <li key={`locked-${t.topic}`} className="[overflow-wrap:anywhere]">
              <span className="font-mono text-xs text-fg">{t.topic}</span> needs a paid plan; asked again <Age at={t.until} now={now} />
            </li>
          ))}
          {s.noData.map((t) => (
            <li key={`none-${t.topic}`} className="[overflow-wrap:anywhere]">
              <span className="font-mono text-xs text-fg">{t.topic}</span>: {t.reason}; asked again <Age at={t.until} now={now} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The proxy routes by host and port, and the keyless fallback's traffic through them this month. */
export function RoutesSection({ routes }: { routes: RoutesReport }) {
  const f = routes.fallback;
  if (routes.routes.length === 0) {
    return (
      <Notice tone="info" title="No proxy routes are configured">
        Set PROXY_ROUTES on the backend so keyless sources that refuse this server (GDELT above all) are asked again through a route.
      </Notice>
    );
  }
  return (
    <div data-testid="routes">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Tile label="Routes" value={formatNumber(routes.routes.length)} hint={f && f.restingRoutes.length > 0 ? `${f.restingRoutes.length} resting` : "all answering"} tone={f && f.restingRoutes.length > 0 ? "warn" : undefined} />
        <Tile label="Fallback bandwidth" value={f ? `${f.pct.toLocaleString("en-US", { maximumFractionDigits: 1 })}%` : "off"} hint={f ? `${size(f.bytes)} of ${size(f.capBytes)}, ${formatNumber(f.requests)} ${f.requests === 1 ? "request" : "requests"}` : "not configured"} />
      </div>
      {f && f.sources.length > 0 ? (
        <ul className="mt-3 grid gap-2 sm:grid-cols-2" aria-label="Fallback budget per source">
          {f.sources.map((x) => (
            <li key={x.source} className="rounded-lg border border-line bg-surface px-3 py-2 text-[13px]">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-fg">{x.source}</span>
                <span className="tabular-nums text-muted">
                  {size(x.bytes)} <span className="text-subtle">of {size(x.capBytes)}</span>
                </span>
              </div>
              <div className="mt-1.5">
                <Meter pct={x.pct} tone={x.allowedBytes > 0 && x.bytes >= x.allowedBytes ? "warn" : "accent"} label={`${x.source} fallback this month`} />
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="mt-3 font-mono text-xs text-muted [overflow-wrap:anywhere]" title="Route hosts and ports">
        {routes.routes.join(" · ")}
      </p>
    </div>
  );
}

export function Tile({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: "ok" | "warn" | "bad" }) {
  const color = tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn" : tone === "ok" ? "text-ok" : "text-fg";
  return (
    <div className="h-full min-w-0 rounded-xl border border-line bg-surface px-3.5 py-3 shadow-card">
      <p className="text-xs text-subtle [overflow-wrap:anywhere]">{label}</p>
      <p className={`mt-1 text-lg font-semibold tabular-nums [overflow-wrap:anywhere] ${color}`}>{value}</p>
      {hint ? <p className="mt-0.5 text-xs text-subtle [overflow-wrap:anywhere]">{hint}</p> : null}
    </div>
  );
}
