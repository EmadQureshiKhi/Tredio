"use client";
import { Activity, Boxes, Cpu, FileCode2, Fuel, KeyRound, Radio } from "lucide-react";
import type { ReactNode } from "react";
import { Badge, Card, cn, ErrorNote, ExplorerLink, RefreshIcon, Skeleton, HeroArt } from "@/components/ui";
import { DEPLOYMENT, explorerAddress, solscanAddress } from "@/lib/config";
import type { SystemStatus } from "@/lib/api";
import { integer, shortAddress } from "@/lib/format";
import { useTrends } from "@/lib/hooks/queries";
import { useNow } from "@/features/portfolio/parts";
import { useProgramConfig } from "@/features/trend/data";
import { PAUSE } from "@tredio/sdk/browser";
import { type EnclaveView, PROGRAM_LABELS, serviceInfo, useEnclave, useStatusPage } from "./data";

// #mainnet: the cluster name and explorer links follow the deployment file.

/** Seconds as "8s", "4m 12s" or "3h 5m". */
function age(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Public system status: every service and the oracle, refreshed every ten seconds. */
export default function Status() {
  const status = useStatusPage();
  const now = useNow();
  const s = status.data;
  // Ages are as of the check; keep them ticking until the next one.
  const since = s ? Math.max(0, now / 1000 - s.at) : 0;
  return (
    <div className="flex flex-col gap-6 lg:gap-8">
      <header className="relative flex flex-col gap-3 overflow-hidden rounded-[24px] border border-line bg-surface px-5 py-6 sm:flex-row sm:items-end sm:justify-between sm:px-8 sm:py-8">
        <HeroArt art="hall" />
        <div className="min-w-0">
          <h1 className="font-display text-[30px] leading-[1.1] text-text sm:text-[36px]">System status</h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-[22px] text-text-2">The live health of everything behind Tredio, checked every ten seconds.</p>
        </div>
        <div className="flex items-center gap-2 self-start sm:self-auto">
          <button
            type="button"
            onClick={() => void status.refetch()}
            disabled={status.isFetching}
            className="flex h-8 items-center gap-2 rounded-full border border-line bg-surface px-3 text-[12.5px] text-text-2 transition-colors hover:border-line-strong hover:text-text disabled:cursor-default"
            data-testid="status-refresh"
          >
            <RefreshIcon spinning={status.isFetching} className="size-3.5" />
            {s ? <span className="num">Checked {age(since)} ago</span> : "Checking"}
          </button>
        </div>
      </header>

      {status.isLoading ? <StatusSkeleton /> : null}
      {status.error && !s ? <ErrorNote message={`${status.error.message} The status of the services cannot be checked right now.`} onRetry={() => void status.refetch()} /> : null}
      {s ? (
        <>
          <Overall s={s} since={since} stale={status.isError} />
          <div className="grid gap-6 lg:grid-cols-2">
            <OracleCard s={s} since={since} />
            <ChainCard s={s} since={since} />
          </div>
          <SignersCard s={s} />
          <EnclaveCard />
          <ServicesCard s={s} since={since} />
          <ProgramsCard s={s} />
          <FleetCard s={s} />
        </>
      ) : null}
    </div>
  );
}

function Dot({ ok, pulse }: { ok: boolean; pulse?: boolean }) {
  return <span className={cn("inline-block size-2.5 shrink-0 rounded-full", ok ? "bg-up" : "bg-down", pulse && ok && "live-dot")} aria-hidden />;
}

function StateBadge({ ok, testId }: { ok: boolean; testId?: string }) {
  return (
    <Badge tone={ok ? "up" : "down"} className="min-w-[52px] justify-center">
      <span data-testid={testId} data-ok={ok}>
        {ok ? "Up" : "Down"}
      </span>
    </Badge>
  );
}

function Overall({ s, since, stale }: { s: SystemStatus; since: number; stale: boolean }) {
  // A service that answered but reported a problem (a low balance) is not "not answering": say which is which.
  const silent = [...s.services.filter((x) => !x.ok && x.latencyMs === null).map((x) => serviceInfo(x.name).label), ...(s.oracle.ok ? [] : ["the attention oracle"]), ...(s.chain.ok ? [] : ["the Solana head"])];
  const troubled = s.services.filter((x) => !x.ok && x.latencyMs !== null).map((x) => `${serviceInfo(x.name).label} (${x.issue ?? "reports a problem"})`);
  const count = silent.length + troubled.length;
  const problems = [silent.length ? `not answering: ${silent.join(", ")}` : null, troubled.length ? `reporting a problem: ${troubled.join(", ")}` : null].filter(Boolean).join("; ");
  const lastRun = s.oracle.lastUpdateAgeSec === null ? null : s.oracle.lastUpdateAgeSec + since;
  return (
    <section aria-label="Overall status" className="relative overflow-hidden rounded-[24px] border border-line bg-surface px-5 py-6 sm:px-8 sm:py-7" data-testid="status-overall" data-ok={s.ok}>
      <div aria-hidden className={cn("pointer-events-none absolute -right-24 -top-28 size-72 rounded-full blur-3xl", s.ok ? "bg-up-soft" : "bg-warn-soft")} />
      <div className="relative flex items-center gap-3">
        <span className={cn("flex size-10 items-center justify-center rounded-full", s.ok ? "bg-up-soft text-up" : "bg-warn-soft text-warn")}>
          <Activity className="size-5" aria-hidden />
        </span>
        <p className="font-display text-[28px] leading-tight text-text sm:text-[34px]">{s.ok ? "All systems live" : "Some systems need attention"}</p>
      </div>
      <p className="relative mt-3 max-w-2xl text-[14px] leading-[22px] text-text-2">
        {s.ok
          ? `Every service answered and the oracle measured attention ${lastRun === null ? "recently" : `${age(lastRun)} ago`}.`
          : `${count === 1 ? "One part is" : `${count} parts are`} ${problems || "not ready"}. Positions and funds stay safe on chain; actions that need ${count === 1 ? "it" : "them"} wait until ${count === 1 ? "it is" : "they are"} back.`}
      </p>
      {stale ? <p className="relative mt-2 text-[12.5px] text-warn">The last check failed; showing the previous result.</p> : null}
    </section>
  );
}

function Fact({ label, value, tone, testId }: { label: string; value: ReactNode; tone?: "up" | "down" | "warn"; testId?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[13.5px]">
      <span className="text-text-2">{label}</span>
      <span className={cn("num text-right font-strong", tone === "up" ? "text-up" : tone === "down" ? "text-down" : tone === "warn" ? "text-warn" : "text-text")} data-testid={testId}>
        {value}
      </span>
    </div>
  );
}

function OracleCard({ s, since }: { s: SystemStatus; since: number }) {
  const trends = useTrends();
  const lastRun = s.oracle.lastUpdateAgeSec === null ? null : s.oracle.lastUpdateAgeSec + since;
  const live = trends.data?.trends.length;
  return (
    <Card className="flex flex-col gap-4 p-5 sm:p-6" data-testid="status-oracle">
      <div className="flex items-start justify-between gap-3">
        <span className="flex items-center gap-2.5">
          <Radio className="size-[18px] text-primary" aria-hidden />
          <h2 className="whitespace-nowrap font-strong text-[15px] text-text">Attention oracle</h2>
        </span>
        <StateBadge ok={s.oracle.ok} testId="oracle-state" />
      </div>
      <div>
        <p className="text-[11.5px] uppercase tracking-[0.08em] text-text-3">Last report</p>
        <p className="num-display mt-1 font-display text-[40px] leading-none text-text" data-testid="oracle-age">
          {lastRun === null ? "Never" : `${age(lastRun)} ago`}
        </p>
      </div>
      <div className="flex flex-col gap-2 border-t border-line pt-4">
        <Fact label="Live trends" value={live === undefined ? "..." : integer(live)} testId="live-trends" />
        <Fact label="Trends behind on reports" value={integer(s.oracle.staleTrends)} tone={s.oracle.staleTrends > 0 ? "warn" : undefined} testId="stale-trends" />
        {(s.oracle.heldTrends ?? 0) > 0 ? <Fact label="Waiting for a second live source" value={integer(s.oracle.heldTrends ?? 0)} tone="warn" testId="held-trends" /> : null}
        <Fact label="Signatures a report needs" value={s.oracle.threshold === null ? "-" : `${s.oracle.threshold} of ${s.oracle.signers.length}`} testId="oracle-threshold" />
      </div>
      <p className="text-[13px] leading-5 text-text-2">The oracle&apos;s sources are social posts on X, YouTube, TikTok, Reddit, Instagram and news (distinct creators, through LunarCrush), Bluesky (distinct people posting, at most a quarter of any index) and Wikipedia, with Hacker News as a boost and smart-money flows for crypto; each trend&apos;s page shows which of them read it now. Each signer counts every reading again at its source, with the search terms the trend&apos;s listing fixed, and recomputes the index before signing; an index needs at least two sources, each reading counting until its source sends a newer one (a trend with fewer holds its index and pauses trading until a second returns), and the registry accepts a report only with enough of their signatures. Perps fill at it, and every Up/Down series settles on it.</p>
    </Card>
  );
}

/** The cluster the programs run on, as the API sees its newest slot. */
/** The areas the program's config pauses, in words (state.rs `pause`). */
const PAUSED_AREAS: Array<[number, string]> = [
  [PAUSE.ACCOUNTS, "new accounts"],
  [PAUSE.SERIES, "new series and sets"],
  [PAUSE.BOOK, "order placing"],
  [PAUSE.PERPS, "perp opens"],
  [PAUSE.REPORTS, "oracle reports"],
];

function ChainCard({ s, since }: { s: SystemStatus; since: number }) {
  const age2 = s.chain.ageSec === null ? null : s.chain.ageSec + since;
  const config = useProgramConfig().data;
  const paused = config ? PAUSED_AREAS.filter(([bit]) => (config.paused & bit) !== 0).map(([, name]) => name) : null;
  return (
    <Card className="flex flex-col gap-4 p-5 sm:p-6" data-testid="status-chain">
      <div className="flex items-start justify-between gap-3">
        <span className="flex items-center gap-2.5">
          <Boxes className="size-[18px] text-primary" aria-hidden />
          <h2 className="whitespace-nowrap font-strong text-[15px] text-text">Solana {s.cluster}</h2>
        </span>
        <StateBadge ok={s.chain.ok} testId="chain-state" />
      </div>
      <div>
        <p className="text-[11.5px] uppercase tracking-[0.08em] text-text-3">Newest slot</p>
        <p className="num-display mt-1 font-display text-[40px] leading-none text-text" data-testid="chain-slot">
          {s.chain.slot === null ? "-" : integer(s.chain.slot)}
        </p>
      </div>
      <div className="flex flex-col gap-2 border-t border-line pt-4">
        <Fact label="Block age" value={age2 === null ? "-" : age(age2)} tone={s.chain.ok ? undefined : "warn"} />
        <Fact label="Paused" value={paused === null ? "-" : paused.length === 0 ? "nothing" : paused.join(", ")} tone={paused?.length ? "warn" : undefined} />
        {s.accounts ? (
          <Fact
            label="Trading accounts"
            value={`${integer(s.accounts.people)} ${s.accounts.people === 1 ? "person" : "people"}, ${integer(s.accounts.demo)} demo, ${integer(s.accounts.house)} house`}
            testId="accounts-by-label"
          />
        ) : null}
      </div>
      <p className="text-[13px] leading-5 text-text-2">
        Every market, account and session lives in the Tredio program on Solana. Slots land about every 400 ms; a trade from a session confirms in a second or two.
        {s.accounts ? " Demo traders, test accounts and the house market maker are the team's own, labelled on chain." : ""}
      </p>
    </Card>
  );
}

/** Links to both explorers for an address. */
function Explorers({ address, testId }: { address: string; testId?: string }) {
  return (
    <span className="flex shrink-0 items-center gap-3">
      <ExplorerLink href={explorerAddress(address)} className="num font-mono text-[12.5px] text-text-2" testId={testId}>
        {shortAddress(address)}
      </ExplorerLink>
      <a href={solscanAddress(address)} target="_blank" rel="noreferrer" className="text-[12px] text-text-3 transition-colors hover:text-text">
        Solscan
      </a>
    </span>
  );
}

/** The oracle's signer set as the registry holds it, and the threshold a report needs. */
function SignersCard({ s }: { s: SystemStatus }) {
  const signers = s.oracle.signers.length ? s.oracle.signers : DEPLOYMENT.oracle.signers;
  // Who runs each key and where (deployments/<cluster>.json `oracle.operators`; deploy/signer/OPERATORS.md).
  const operatorOf = (k: string) => DEPLOYMENT.oracle.operators.find((o) => o.address === k);
  const threshold = s.oracle.threshold ?? DEPLOYMENT.oracle.threshold;
  const enclave = useEnclave().data;
  return (
    <Card className="overflow-hidden" data-testid="status-signers">
      <div className="flex items-start gap-2.5 px-5 pb-4 pt-5 sm:px-6">
        <KeyRound className="mt-0.5 size-[18px] shrink-0 text-primary" aria-hidden />
        <div>
          <h2 className="font-strong text-[15px] text-text">
            Oracle signers <span className="num ml-1 rounded-full bg-surface-2 px-2 font-strong text-[12px] leading-5 text-text-2">{threshold} of {signers.length}</span>
          </h2>
          <p className="mt-0.5 text-[13px] text-text-2">The keys the registry trusts, read from the chain. A report counts only with {threshold} of their signatures over its exact bytes, checked by Solana&rsquo;s Ed25519 precompile. Each signer holds its own key on its own machine, in a different region; the Tredio team runs all of them, and one runs in a hardware enclave whose attestation anyone can check.</p>
        </div>
      </div>
      <ul className="grid grid-cols-1 divide-y divide-line border-t border-line sm:grid-cols-2 sm:divide-y-0">
        {signers.map((k, i) => (
          <li key={k} className={cn("flex min-w-0 items-center justify-between gap-3 px-5 py-3 sm:px-6", i >= 2 && "sm:border-t sm:border-line", i % 2 === 1 && "sm:border-l sm:border-line")} data-testid="oracle-signer">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-strong text-[13.5px] text-text">
              <span className="whitespace-nowrap">Signer {i + 1}</span>
              {enclave?.signer === k ? (
                <Badge tone={enclave.verified ? "up" : "warn"} data-testid="signer-enclave-badge">
                  {enclave.verified ? "Enclave, attested" : "Enclave"}
                </Badge>
              ) : null}
              {operatorOf(k) ? (
                <span className="basis-full font-normal text-[12px] leading-4 text-text-3" data-testid="signer-operator">
                  {operatorOf(k)!.operator}, {operatorOf(k)!.where.replace(/^Google Cloud /, "")}
                </span>
              ) : null}
            </span>
            <Explorers address={k} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** The enclave signer: what Google's attestation service vouches for, checked by the API from a fresh nonce. */
function EnclaveCard() {
  const q = useEnclave();
  const e: EnclaveView | undefined = q.data;
  if (!e || !e.configured) return null;
  const rows: Array<[string, ReactNode, boolean]> = [
    ["Hardware", e.hardware === "GCP_AMD_SEV" ? "AMD SEV Confidential VM" : (e.hardware ?? "-"), !!e.hardware?.startsWith("GCP_AMD_SEV") || e.hardware === "GCP_INTEL_TDX"],
    ["Software", e.software === "CONFIDENTIAL_SPACE" ? `Confidential Space${e.production ? ", production image" : ""}` : (e.software ?? "-"), e.software === "CONFIDENTIAL_SPACE" && e.production],
    ["Operator access", e.debug === "disabled-since-boot" ? "None: debugging off since boot" : (e.debug ?? "-"), e.debug === "disabled-since-boot"],
    ["Image", e.imageDigest ? <span className="num">{e.imageDigest.slice(0, 19)}&hellip; (commit {e.commit})</span> : "-", !!e.imageDigest],
    ["Answers to", e.coordinator ? <span className="num">{shortAddress(e.coordinator)}, the oracle coordinator</span> : "-", !!e.coordinator],
    ["Its key", e.signer ? <span className="num">{shortAddress(e.signer)}{e.inSignerSet ? ", in the signer set" : ", not in the signer set"}</span> : "-", e.inSignerSet],
  ];
  return (
    <Card className="overflow-hidden" data-testid="status-enclave" data-verified={e.verified}>
      <div className="px-5 pb-4 pt-5 sm:px-6">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <Cpu className="size-[18px] shrink-0 text-primary" aria-hidden />
            <h2 className="font-strong text-[15px] text-text">Enclave signer</h2>
          </div>
          <Badge tone={e.verified ? "up" : "warn"} data-testid="enclave-verdict">{e.verified ? "Attested" : "Not verified"}</Badge>
        </div>
        <p className="mt-0.5 pl-7 text-[13px] text-text-2 sm:pr-24">
          One signer runs inside Google Cloud Confidential Space. Its key is made in memory and never leaves; no one, Tredio included, can log in. Google&rsquo;s attestation service signs a token naming the exact image it runs and its key, checked here from a fresh nonce. Check it yourself with <span className="num whitespace-nowrap text-text">pnpm verify:enclave</span>.
        </p>
      </div>
      <dl className="grid border-t border-line sm:grid-cols-2">
        {rows.map(([label, value, ok], i) => (
          <div key={label} className={cn("flex items-start justify-between gap-4 px-5 py-3 sm:px-6", i >= 1 && "border-t border-line", i === 1 && "sm:border-t-0", i % 2 === 1 && "sm:border-l sm:border-line")}>
            <dt className="shrink-0 text-[13px] text-text-2">{label}</dt>
            <dd className={cn("min-w-0 text-right text-[13px] [overflow-wrap:anywhere]", ok ? "text-text" : "text-down")}>{value}</dd>
          </div>
        ))}
      </dl>
      {e.problems.length ? <p className="border-t border-line px-5 py-3 text-[12.5px] text-down sm:px-6">{e.problems.join("; ")}</p> : null}
    </Card>
  );
}

/** A process that started this long ago or less was restarted recently: worth saying. */
const RECENT_START_SEC = 15 * 60;

function ServicesCard({ s, since }: { s: SystemStatus; since: number }) {
  return (
    <Card className="overflow-hidden" data-testid="status-services">
      <div className="px-5 pb-4 pt-5 sm:px-6">
        <h2 className="font-strong text-[15px] text-text">Services</h2>
        <p className="mt-0.5 text-[13px] text-text-2">Each one&rsquo;s health endpoint, as Tredio&rsquo;s API reaches it.</p>
      </div>
      {s.services.length === 0 ? (
        <p className="border-t border-line px-5 py-4 text-[13px] text-text-3 sm:px-6">This API does not check any services.</p>
      ) : (
        <ul className="divide-y divide-line border-t border-line">
          {s.services.map((x) => {
            const info = serviceInfo(x.name);
            return (
              <li key={x.name} className="flex flex-col gap-2 px-5 py-4 sm:flex-row sm:items-start sm:gap-6 sm:px-6" data-testid="status-service" data-name={x.name} data-ok={x.ok}>
                <div className="flex items-center justify-between gap-3 sm:w-[180px] sm:shrink-0 sm:justify-start">
                  <span className="flex items-center gap-2.5 font-strong text-[14px] text-text">
                    <Dot ok={x.ok} />
                    {info.label}
                  </span>
                  <span className="num text-[12.5px] text-text-3 sm:hidden">{x.latencyMs !== null ? `${x.latencyMs} ms` : x.ok ? "" : "no answer"}</span>
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] leading-5 text-text-2">{info.body}</p>
                  {!x.ok && x.latencyMs !== null ? <p className="mt-1 text-[12.5px] leading-[18px] text-warn">Answered, and reports: {x.issue ?? "a problem"}.</p> : null}
                  {x.startedAt && s.at - x.startedAt + since < RECENT_START_SEC ? (
                    <p className="mt-1 text-[12.5px] leading-[18px] text-text-3" data-testid="service-restarted">
                      Restarted {age(s.at - x.startedAt + since)} ago.
                    </p>
                  ) : null}
                </div>
                <div className="hidden shrink-0 items-center gap-3 sm:flex">
                  <span className="num w-[64px] text-right text-[12.5px] text-text-3">{x.latencyMs !== null ? `${x.latencyMs} ms` : x.ok ? "" : "no answer"}</span>
                  <StateBadge ok={x.ok} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/** The programs and the accounts everything runs through, each on the Solana Explorer and Solscan. */
function ProgramsCard({ s }: { s: SystemStatus }) {
  const programs = s.programs.length ? s.programs.map((p) => ({ name: PROGRAM_LABELS[p.name] ?? p.name, address: p.address })) : Object.entries(DEPLOYMENT.programs).map(([name, address]) => ({ name: PROGRAM_LABELS[name] ?? name, address }));
  const rows = [
    ...programs.map((p) => ({ ...p, note: "Program" })),
    { name: "Registry", address: DEPLOYMENT.accounts.registry, note: "Every trend's index and history" },
    { name: "USDC vault", address: DEPLOYMENT.accounts.vault, note: "Holds every account's USDC" },
    { name: "Perps pool", address: DEPLOYMENT.accounts.pool, note: "The perps' counterparty" },
    { name: s.cluster === "devnet" ? "Test USDC" : "USDC", address: s.usdcMint || DEPLOYMENT.accounts.usdcMint, note: "Mint" },
    // Who can change the programs: no single key, a release needs the multisig's members.
    ...(DEPLOYMENT.squads
      ? [{ name: "Upgrade authority", address: DEPLOYMENT.squads.multisig, note: `A Squads multisig: a release needs ${DEPLOYMENT.squads.threshold} of its ${DEPLOYMENT.squads.members.length} members` }]
      : []),
  ];
  return (
    <Card className="overflow-hidden" data-testid="status-programs">
      <div className="flex items-start gap-2.5 px-5 pb-4 pt-5 sm:px-6">
        <FileCode2 className="mt-0.5 size-[18px] shrink-0 text-primary" aria-hidden />
        <div>
          <h2 className="font-strong text-[15px] text-text">Programs and accounts</h2>
          <p className="mt-0.5 text-[13px] text-text-2">Where Tredio lives on Solana {s.cluster}. Every account opens on the explorer.</p>
        </div>
      </div>
      <ul className="divide-y divide-line border-t border-line">
        {rows.map((r) => (
          <li key={r.address} className="flex items-center justify-between gap-3 px-5 py-3.5 sm:px-6" data-testid="status-program" data-name={r.name}>
            <span className="flex min-w-0 flex-col">
              <span className="font-strong text-[14px] text-text">{r.name}</span>
              <span className="text-[12px] leading-[17px] text-text-3">{r.note}</span>
            </span>
            <Explorers address={r.address} testId="program-link" />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** The fleet: each key a service sends from, with its SOL for fees. */
function FleetCard({ s }: { s: SystemStatus }) {
  if (s.fleet.length === 0) return null;
  return (
    <Card className="overflow-hidden" data-testid="status-fleet">
      <div className="flex items-start gap-2.5 px-5 pb-4 pt-5 sm:px-6">
        <Fuel className="mt-0.5 size-[18px] shrink-0 text-primary" aria-hidden />
        <div>
          <h2 className="font-strong text-[15px] text-text">Service fleet</h2>
          <p className="mt-0.5 text-[13px] text-text-2">The keys Tredio&rsquo;s services send from, with the SOL each holds for fees. People never need SOL; these keys pay.</p>
        </div>
      </div>
      <ul className="divide-y divide-line border-t border-line">
        {s.fleet.map(({ sol: balance, ...w }) => (
          <li key={`${w.service}-${w.address}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-5 py-3.5 sm:px-6" data-testid="fleet-wallet" data-account={w.address}>
            <span className="flex min-w-0 items-center gap-2">
              <span className="font-strong text-[14px] text-text">{serviceInfo(w.service).label}</span>
              {w.label && w.label.toLowerCase() !== w.service.toLowerCase() ? <span className="truncate text-[12.5px] text-text-3">{w.label}</span> : null}
            </span>
            <span className="flex items-center gap-3">
              <Explorers address={w.address} />
              <span className="num font-strong text-[13.5px] text-text">{balance === null ? "-" : `${balance.toLocaleString("en-US", { maximumFractionDigits: 3 })} SOL`}</span>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function StatusSkeleton() {
  return (
    <div className="flex flex-col gap-6" aria-hidden>
      <Skeleton className="h-[148px] rounded-[24px]" />
      <Skeleton className="h-[300px] rounded-[18px]" />
      <Skeleton className="h-[320px] rounded-[18px]" />
    </div>
  );
}
