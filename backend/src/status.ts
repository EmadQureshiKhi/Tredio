import { measurable, type Readings } from "@tredio/sdk";
import type { ChainReader } from "./chain";
import { addressUrl } from "./deployment";
import { baseOf } from "./identifiers";

/**
 * The public status view: each service's health endpoint, the oracle's freshness and signer set,
 * and the chain head, as up or down plus the SOL each service holds for fees (the detail stays on
 * each service and behind admin sign-in).
 *
 * Every Tredio service answers /health the same way: `ok`, `alerts` (a map of name to text),
 * `lastWorkAt` and `startedAt` (unix seconds), and the keys it sends from, each as an object with
 * an `address` and its `sol` (the sponsor's `sponsor`, the keeper's `keeper`, ...), or as a
 * `wallets` list.
 */

export interface ServiceProbe {
  name: string;
  url: string;
  /** Its outage is a warning in the admin system view, not critical. */
  optional?: boolean;
  /** How long it may go without doing its work before the admin system view reads it as stalled (ms). */
  staleMs?: number;
}

/**
 * name=url entries, comma-separated, each optionally followed by |-separated flags for the admin
 * system view: `optional` and `staleMin=<minutes>` (`keeper=http://k/health|staleMin=5`). An
 * entry without a name or an http(s) URL is skipped; an unknown or malformed flag throws, so a
 * typo fails at start-up (loadConfig parses every list once).
 */
export function parseServices(value: string | undefined): ServiceProbe[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const [pair = "", ...flags] = entry.split("|").map((f) => f.trim());
      const i = pair.indexOf("=");
      const probe: ServiceProbe = { name: pair.slice(0, i).trim(), url: pair.slice(i + 1).trim() };
      for (const flag of flags.filter(Boolean)) {
        const stale = /^staleMin=(\d+(?:\.\d+)?)$/.exec(flag);
        if (flag === "optional") probe.optional = true;
        else if (stale && Number(stale[1]) > 0) probe.staleMs = Math.round(Number(stale[1]) * 60_000);
        else throw new Error(`service ${probe.name || pair}: unknown flag "${flag}" (use optional or staleMin=<minutes>)`);
      }
      return probe;
    })
    .filter((s) => s.name && /^https?:\/\//.test(s.url));
}

/** A key a service sends from, with the SOL it holds for fees and rent. */
export interface ServiceWallet {
  label: string;
  address: string;
  sol: number | null;
  /** Below this the service reports itself unhealthy (SOL), when it says. */
  min: number | null;
}

/** One service as operators see it: reachability plus what its health endpoint reports. */
export interface ServiceDetail {
  name: string;
  ok: boolean;
  latencyMs: number | null;
  /** The health endpoint's HTTP status; null when it did not answer. */
  httpStatus: number | null;
  lastError: string | null;
  /** Alerts the service has raised and not yet cleared. */
  alerts: string[];
  wallets: ServiceWallet[];
  /** When the service last finished its work (unix seconds), if it says. */
  lastWorkAt: number | null;
  /** When the service's process started (unix seconds), if it says: a recent start is a restart. */
  startedAt: number | null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const isAddress = (v: unknown): v is string => typeof v === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);
const message = (v: unknown): string | null => str(v) ?? str(obj(v)?.message) ?? str(obj(v)?.error) ?? null;

function walletOf(label: string, v: unknown): ServiceWallet | null {
  const key = obj(v);
  if (!key || !isAddress(key.address)) return null;
  // A service names the SOL a key holds `sol`.
  const { sol } = key;
  return { label: str(key.label) ?? label, address: key.address, sol: num(sol), min: num(key.min) };
}

/** Reads one service's health body; anything it does not recognize is left out. */
export function describeHealth(body: unknown): Omit<ServiceDetail, "name" | "ok" | "latencyMs" | "httpStatus"> {
  const b = obj(body) ?? {};
  const listed = (Array.isArray(b.wallets) ? b.wallets : []).flatMap((w, i) => walletOf(`wallet ${i + 1}`, w) ?? []);
  // Keys named at the top level: `{ sponsor: { address, sol } }`.
  const named = Object.entries(b).flatMap(([k, v]) => (k === "wallets" ? [] : (walletOf(k, v) ?? [])));
  const wallets = [...listed, ...named].filter((w, i, all) => all.findIndex((x) => x.address === w.address) === i);
  const alerts = Object.entries(obj(b.alerts) ?? {}).map(([k, v]) => (typeof v === "string" && v ? `${k}: ${v}` : k));
  const lastError = message(b.lastError) ?? (b.ok === false ? message(b.error) : null);
  const iso = str(b.startedAt) !== null ? Date.parse(str(b.startedAt)!) : Number.NaN;
  const startedAt = num(b.startedAt) ?? (Number.isFinite(iso) ? Math.floor(iso / 1000) : null);
  return { lastError, alerts, wallets, lastWorkAt: num(b.lastWorkAt), startedAt };
}

/**
 * Why a service is down, in a few public words: it did not answer, or the first alert it raised
 * ("balance: sponsor below 1 SOL" reads "balance sponsor below 1 SOL"). Errors stay in the admin view.
 */
export function publicIssue(s: Pick<ServiceDetail, "ok" | "latencyMs" | "alerts">): string | null {
  if (s.ok) return null;
  if (s.latencyMs === null) return "not answering";
  const alert = s.alerts[0];
  return alert ? alert.replace(/^([\w-]+): /, "$1 ") : "reports a problem";
}

/** Every service's health in detail, for the admin view; never throws. */
export async function serviceDetails(services: readonly ServiceProbe[], fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch): Promise<ServiceDetail[]> {
  return Promise.all(
    services.map(async (s): Promise<ServiceDetail> => {
      const started = Date.now();
      try {
        const res = await fetchImpl(s.url, { signal: AbortSignal.timeout(3000) });
        const latencyMs = Date.now() - started;
        const body: unknown = await res.json().catch(() => null);
        return { name: s.name, ok: res.ok, latencyMs, httpStatus: res.status, ...describeHealth(body) };
      } catch {
        return { name: s.name, ok: false, latencyMs: null, httpStatus: null, lastError: "no answer", alerts: [], wallets: [], lastWorkAt: null, startedAt: null };
      }
    }),
  );
}

/** The chain head is stale past this age. */
export const HEAD_STALE_SEC = 60;

/**
 * Live trends the method cannot measure now: fewer than `METHOD.minSources` attention sources have a
 * live reading (the SDK's `measurable`; a trend's scale moves saturation points only, so its listing
 * time does not matter here). The oracle holds their index rather than report one source alone, and
 * trading on them pauses; that is the method working, not the oracle down.
 */
export function heldTrends(latest: ReadonlyMap<string, Readings>, identifiers: readonly string[], nowSec: number): Set<string> {
  // The collector files a relisted trend's readings (`<base>.2`) under its topic's base name.
  return new Set(identifiers.filter((id) => !measurable(latest.get(id) ?? latest.get(baseOf(id)) ?? {}, nowSec)));
}

/** The identifiers whose readings `heldTrends` may need: each one and its topic's base name. */
export function readingKeys(identifiers: readonly string[]): string[] {
  return [...new Set(identifiers.flatMap((id) => [id, baseOf(id)]))];
}

/**
 * When the oracle last moved a live trend (unix seconds), how many live trends are stale, and how many
 * it holds for want of live sources (not stale: see `heldTrends`).
 */
export function oracleFreshness(
  trends: ReadonlyArray<{ identifier: string; status: string; updatedAt: number }>,
  lastRunId: bigint,
  rotating: ReadonlySet<string>,
  staleSec: number,
  nowSec: number,
  held: ReadonlySet<string> = new Set(),
) {
  const live = trends.filter((t) => t.status === "Active" || t.status === "Cooling");
  const measured = live.filter((t) => !rotating.has(t.identifier) && !held.has(t.identifier));
  // Run ids are at least the report's observation time, so the newest update is the better clock;
  // with nothing live, the last run id stands in.
  const newest = measured.length > 0 ? Math.max(...measured.map((t) => t.updatedAt)) : Number(lastRunId) > 1_000_000_000 ? Number(lastRunId) : null;
  const lastUpdateAgeSec = newest !== null ? Math.max(0, nowSec - newest) : null;
  const staleTrends = measured.filter((t) => nowSec - t.updatedAt > staleSec).length;
  const heldCount = live.filter((t) => !rotating.has(t.identifier) && held.has(t.identifier)).length;
  return { live: live.length, lastUpdateAt: newest, lastUpdateAgeSec, staleTrends, heldTrends: heldCount };
}

/**
 * The public status: up or down for every service, the oracle (with the registry's signer set and
 * threshold) and the chain head (its slot), plus the keys each service sends from and their SOL,
 * all public on chain anyway.
 */
export async function status(
  chain: ChainReader,
  services: readonly ServiceProbe[],
  opts: {
    oracleStaleSec: number;
    fetchImpl?: typeof fetch;
    /** Trends rotating out: stale on purpose. */
    rotating?: ReadonlySet<string>;
    /** Which of these live trends the method holds for want of live sources (see `heldTrends`). */
    held?: (identifiers: string[], nowSec: number) => Promise<ReadonlySet<string>>;
    aiReviews: boolean;
  },
  nowSec = Math.floor(Date.now() / 1000),
) {
  const details = await serviceDetails(services, opts.fetchImpl);
  const cluster = chain.cluster;
  let oracle: { ok: boolean; lastUpdateAgeSec: number | null; lastRunId: string | null; staleTrends: number; heldTrends: number; signers: string[]; threshold: number | null } = {
    ok: false,
    lastUpdateAgeSec: null,
    lastRunId: null,
    staleTrends: 0,
    heldTrends: 0,
    signers: [],
    threshold: null,
  };
  let head: { ok: boolean; ageSec: number | null; slot: number | null } = { ok: false, ageSec: null, slot: null };
  const [registry, block] = await Promise.allSettled([Promise.all([chain.trends(), chain.registryState()]), chain.head()]);
  if (registry.status === "fulfilled") {
    const [trends, state] = registry.value;
    const liveIds = trends.filter((t) => t.status === "Active" || t.status === "Cooling").map((t) => t.identifier);
    const held = opts.held ? await opts.held(liveIds, nowSec).catch(() => new Set<string>()) : new Set<string>();
    const f = oracleFreshness(trends, state.lastRunId, opts.rotating ?? new Set(), opts.oracleStaleSec, nowSec, held);
    oracle = {
      ok: f.lastUpdateAgeSec !== null && f.lastUpdateAgeSec < opts.oracleStaleSec && f.staleTrends === 0,
      lastUpdateAgeSec: f.lastUpdateAgeSec,
      lastRunId: state.lastRunId.toString(),
      staleTrends: f.staleTrends,
      heldTrends: f.heldTrends,
      signers: state.signers,
      threshold: state.threshold,
    };
  }
  if (block.status === "fulfilled") {
    const ageSec = Math.max(0, nowSec - block.value.time);
    head = { ok: ageSec < HEAD_STALE_SEC, ageSec, slot: block.value.slot };
  }
  const fleet = details.flatMap((s) => s.wallets.map(({ label, address, sol }) => ({ service: s.name, label, address, sol, explorer: addressUrl(cluster, address) })));
  const ok = details.every((p) => p.ok) && oracle.ok && head.ok;
  const d = chain.deployment;
  return {
    ok,
    cluster,
    services: details.map((s) => ({ name: s.name, ok: s.ok, latencyMs: s.latencyMs, issue: publicIssue(s), startedAt: s.startedAt })),
    oracle,
    chain: head,
    programs: Object.entries(d.programs).map(([name, address]) => ({ name, address, explorer: addressUrl(cluster, address) })),
    usdcMint: d.accounts.usdcMint,
    /** AI review of candidates: off without an AI key (candidates then wait for a reviewer without one). */
    aiReviews: opts.aiReviews,
    fleet,
    at: nowSec,
  };
}
