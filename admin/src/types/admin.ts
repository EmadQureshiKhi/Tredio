/** Shapes of the backend API (backend/src/api/app.ts). */

/** `retired`: the trend faded (retired after cooling) and left the queue. */
export const CANDIDATE_STATUSES = ["pending", "approved", "rejected", "live", "retired"] as const;
export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];

export const ASSET_CLASSES = ["crypto", "equity", "commodity", "fx", "person", "politics", "topic"] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

export type CandidateSource =
  | "lunarcrush_topic"
  /** Earlier social sources: stored candidates keep them; nothing proposes from them now. */
  | "elfa_trending"
  | "elfa_narrative"
  | "wikipedia_top"
  | "bluesky_trend"
  | "coingecko_trending"
  | "geckoterminal_trending"
  | "link"
  | "seed"
  | "manual";

export interface CandidateAi {
  reason?: string;
  policyFlags?: string[];
  trendWorthy?: boolean;
  duplicateOf?: string | null;
}

/** An admin candidate, in the full form the admin endpoints return. */
export interface Candidate {
  id: number;
  identifier: string;
  displayName: string;
  summary: string | null;
  assetClass: AssetClass;
  keywords: string[];
  article: string | null;
  ticker: string | null;
  source: CandidateSource;
  /** Credit the source's terms require next to its data (CoinGecko, GeckoTerminal), else null. */
  attribution?: { text: string; url: string } | null;
  surfacer: string;
  status: CandidateStatus;
  createdAt: string;
  confidence: number;
  ai: CandidateAi;
  /** Links: { url, platform, title }. Radar: { signal: { kind, ... } }. */
  sourceRef: Record<string, unknown>;
  decidedBy: string | null;
  updatedAt: string;
}

export interface DecisionRequest {
  decision: "approve" | "reject";
  identifier?: string;
  displayName?: string;
  keywords?: string[];
  article?: string | null;
  summary?: string;
}

/** The registry as the backend reads it from Solana. */
export interface ChainHealth {
  cluster: string;
  trends: number;
  live: number;
  /** The newest run id the registry accepted (a u64, as a string); it only increases. */
  lastRunId: string;
}

export interface KeyBudget {
  keys: number;
  leftToday: number;
}

export interface JobHealth {
  job: string;
  lastOkAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastReport: Record<string, unknown> | null;
}

export interface Health {
  ok: boolean;
  /** "ok", or the database error. */
  db: string;
  /** The registry summary, or the error that stopped reading it. */
  chain: ChainHealth | string;
  /** `ai`: the day's AI provider calls the radar and pasted links share. */
  budgets: { lunarcrush: { remainingToday: number | null; reserve: number; resting: string | null } | null; nansen: KeyBudget | null; ai?: KeyBudget | null };
  /** Whether AI reviews run, and the provider names in fallback order. */
  ai: { reviews: boolean; providers: string[] };
  gdelt: "ok" | "resting" | "off";
  jobs: JobHealth[];
}

/** Jobs the admin API can start by hand. */
export const JOB_NAMES = ["radar", "collector", "history"] as const;
export type JobName = (typeof JOB_NAMES)[number];

export interface Trend {
  id: string;
  identifier: string;
  displayName: string | null;
  assetClass: AssetClass;
  status: string;
  index: number;
  peakIndex: number;
  updatedAt: number;
}

export interface TrendsResponse {
  lastRunId: number;
  trends: Trend[];
}

/** One Mainnet waitlist signup (backend/src/waitlist/routes.ts). */
export interface WaitlistRow {
  id: number;
  email: string;
  source: "app" | "landing";
  /** The Tredio account linked in the app, lowercase. */
  account: string | null;
  createdAt: string;
  updatedAt: string;
  invitedAt: string | null;
  unsubscribedAt: string | null;
}

/** A page of the waitlist, newest first, with counts over the whole list (`matching`: the search). */
export interface WaitlistPage {
  total: number;
  invited: number;
  linked: number;
  matching: number;
  limit: number;
  offset: number;
  rows: WaitlistRow[];
}

/** The admin system view (GET /v1/admin/system, backend/src/system.ts). Times are unix milliseconds. */
export type Severity = "critical" | "warning" | "info";
export type SystemArea = "database" | "chain" | "services" | "oracle" | "indexer" | "rpc" | "lunarcrush" | "wallets" | "ai" | "jobs" | "sources" | "freshness";

export interface Problem {
  severity: Severity;
  area: SystemArea;
  title: string;
  detail?: string;
}

/** One line of a service's health: a value, or a time shown as an age. */
export interface Fact {
  label: string;
  value?: string;
  at?: number;
  tone?: "ok" | "warn" | "bad" | "neutral";
}

export type ServiceState = "up" | "degraded" | "down";

/** A key a service sends from, with the SOL it holds for fees and rent. */
export interface ServiceWallet {
  label: string;
  address: string;
  sol: number | null;
  /** Below this the service reports itself unhealthy (SOL), when it says. */
  min: number | null;
}

/** One RPC provider a service uses, by label only (never a key). */
export interface RpcEndpoint {
  provider: string;
  requests: number;
  failures: number;
  healthy: boolean;
}

export interface ServiceReport {
  name: string;
  state: ServiceState;
  core: boolean;
  httpStatus: number | null;
  latencyMs: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  alerts: string[];
  facts: Fact[];
  wallets: ServiceWallet[];
  rpc: RpcEndpoint[];
  reason: string | null;
  /** Read by the backend itself (backend, oracle), not from a health endpoint. */
  derived: boolean;
}

/** LunarCrush's allowance as the backend's client last read it (sources/lunarcrush.ts `status`). */
export interface LunarcrushStatus {
  configured: true;
  remaining: number | null;
  dayLimit: number | null;
  resetAt: number | null;
  reserve: number;
  calls: { ok: number; refused: number; failed: number };
  resting: { reason: string; until: number } | null;
  lastError: string | null;
  lastStatus: number | null;
  lastOkAt: number | null;
  /** Each key by its last four characters, never the key. */
  keys?: Array<{ key: string; remaining: number | null; resetAt: number | null; out: { reason: string; until: number } | null; ok: number; lastError: string | null }>;
  locked: Array<{ topic: string; until: number }>;
  noData: Array<{ topic: string; until: number; reason: string }>;
}

export interface LunarcrushReport {
  configured: boolean;
  status: LunarcrushStatus | null;
  refreshSec: number;
  candidateRefreshSec: number;
}

export interface RoutesReport {
  /** Each route's host and port, never its credentials. */
  routes: string[];
  fallback: {
    capBytes: number;
    bytes: number;
    requests: number;
    month: string;
    pct: number;
    sources: Array<{ source: string; bytes: number; requests: number; capBytes: number; allowedBytes: number; pct: number }>;
    restingRoutes: Array<{ route: string; reason: string; until: number; failures: number }>;
  } | null;
}

export type SourceState = "ok" | "idle" | "resting" | "failing" | "off";

export interface SourceReport {
  name: string;
  label: string;
  state: SourceState;
  requests: number;
  ok: number;
  errors: number;
  rateLimited: number;
  lastOkAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  newestReadingAt: number | null;
  readingsLastHour: number | null;
  staleReadings: boolean;
  note: string | null;
}

export interface AiProviderReport {
  name: string;
  requests: number;
  ok: number;
  failures: number;
  lastOkAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  benchedUntil: number | null;
  state: SourceState;
}

export interface JobReport {
  job: string;
  lastOkAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  intervalSec: number | null;
  state: "ok" | "failing" | "stale" | "never";
}

export interface RecentError {
  source: string;
  message: string;
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

/** A key a service sends from, as the fleet lists it. */
export interface WalletRow {
  name: string;
  address: string;
  sol: number | null;
  min: number | null;
}

export interface SystemReport {
  at: number;
  status: "ok" | "degraded" | "critical";
  problems: Problem[];
  database: { ok: boolean; latencyMs: number | null; error: string | null };
  chain: { ok: boolean; cluster: string; slot: number | null; slotAt: number | null; ageSec: number | null; error: string | null };
  indexer: {
    configured: boolean;
    ok: boolean;
    syncedSlot: number | null;
    chainSlot: number | null;
    lagSlots: number | null;
    lagSec: number | null;
    eventsProcessed: number | null;
    eventsPerMin: number | null;
    programs: Array<{ program: string; slot: number | null; syncedSlot: number | null; syncedAt: number | null }>;
    error: string | null;
  };
  oracle: {
    ok: boolean;
    lastUpdateAt: number | null;
    lastUpdateAgeSec: number | null;
    lastRunId: string | null;
    signers: string[];
    threshold: number | null;
    staleAfterSec: number;
    liveTrends: number | null;
    totalTrends: number | null;
    staleTrends: number | null;
    /** Live trends held for want of a second live source (older APIs omit it). */
    heldTrends?: number | null;
    oldestUpdateAgeSec: number | null;
    retireWindowSec: number | null;
    lastIndexedRun: { runId: number; updated: number; rejected: number; signers: number; at: number; signature: string } | null;
    lastSettlementAt: number | null;
    settlements24h: number | null;
    error: string | null;
  };
  services: ServiceReport[];
  rpc: { services: Array<{ service: string; endpoints: RpcEndpoint[] }> };
  lunarcrush: LunarcrushReport;
  routes: RoutesReport;
  sources: SourceReport[];
  ai: { providers: AiProviderReport[]; leftToday: number | null; dailyCalls: number };
  jobs: JobReport[];
  wallets: { rows: WalletRow[] };
  errors: RecentError[];
}

/** One report the registry accepted, its signatures checked over the exact bytes (GET /v1/admin/oracle). */
export interface LoggedReport {
  signature: string;
  blockTime: number | null;
  feePayer: string;
  ok: boolean;
  signers: string[];
  invalid: number;
  runId: string;
  observedAt: number;
  updates: Array<{ slot: number; number: number; index: number }>;
}

export interface LoggedListing {
  signature: string;
  blockTime: number | null;
  feePayer: string;
  ok: boolean;
  signers: string[];
  invalid: number;
  slot: number;
  number: number;
  identifier: string;
  index: number;
  surfacer: string;
}

export interface OracleLogView {
  registry: string;
  signers: string[];
  threshold: number;
  lastRunId: string;
  scanned: number;
  reports: LoggedReport[];
  listings: LoggedListing[];
  at: number;
}

/** One rotation: a faded live trend making room for a stronger approved candidate. */
export interface RotationRow {
  id: number;
  identifier: string;
  base: string;
  trendId: string;
  replacement: string | null;
  reason: string;
  status: "rotating" | "done" | "cancelled";
  startedAt: string;
  finishedAt: string | null;
}

export interface BoardTrend {
  identifier: string;
  base: string;
  displayName: string | null;
  status: string;
  index: number;
  peakIndex: number;
  ageSec: number;
  pinned: boolean;
  rotatingOut: boolean;
  /** Its market on Phoenix for read-only price context: an admin's link, its ticker's match, or none. */
  market: { symbol: string | null; linkedBy: "admin" | "ticker" | null };
  /** Its mentions over the last day, as the queue counts them. */
  mentions: number;
  /** Which rotation rules it meets now; `weaker` is fewer mentions than the strongest candidate waiting. */
  meets: { age: boolean; faded: boolean; belowMedian: boolean; weaker: boolean };
}

export interface RotationBoard {
  rules: { enabled: boolean; maxLive: number; minAgeSec: number; fadeRatio: number; timeoutSec: number; listGraceSec: number; cooldownSec: number };
  median: number | null;
  /** The approved candidate with the most mentions, the bar a live trend must fall under. */
  strongest: { identifier: string; mentions: number } | null;
  /** Kept topics not live now: they list again first, crypto without smart-money inflow. */
  keptWaiting: string[];
  /** Community picks: candidates enough accounts wait on, tried right after kept topics (most awaited first). */
  picks?: Array<{ identifier: string; watchers: number }>;
  pickRules?: { minWatchers: number; max: number };
  active: RotationRow | null;
  recent: RotationRow[];
  live: BoardTrend[];
}


/** Social moderation (backend/src/social/moderation.ts). Hidden content leaves every public view and can be restored. */
export const MODERATION_STATES = ["all", "visible", "hidden"] as const;
export type ModerationState = (typeof MODERATION_STATES)[number];
export type ContentKind = "posts" | "calls" | "signals";
/** `remove_*` are from before moderation hid rows: those were deleted and cannot be restored. */
export type ModerationAction = "rename_caller" | "remove_call" | "remove_post" | "hide_call" | "hide_post" | "restore_call" | "restore_post" | "hide_signal" | "restore_signal";

/** The newest moderation of a call or post. */
export interface LastModeration {
  admin: string;
  action: ModerationAction;
  reason: string;
  at: string;
}

interface Moderated {
  id: number;
  /** The caller identity: an Ed25519 key's base58 address. */
  caller: string;
  handle: string | null;
  identifier: string;
  hiddenAt: string | null;
  lastAction: LastModeration | null;
}

export interface ModeratedPost extends Moderated {
  body: string;
  replyTo: number | null;
  callId: number | null;
  createdAt: string;
}

export interface ModeratedCall extends Moderated {
  direction: "up" | "down";
  horizonSec: number;
  note: string | null;
  /** Unix seconds. */
  calledAt: number;
  openingIndex: number;
  resolvesAt: number;
  closingIndex: number | null;
  outcome: "open" | "hit" | "miss" | "void";
}

/** A paid signal: in the clear when the API holds the signals secret (`identifier` is then its market), else sealed. */
export interface ModeratedSignal extends Moderated {
  /** Unix seconds. */
  issuedAt: number;
  revealAt: number;
  commitTx: string;
  signal: { kind: "open" | "close"; market: string; side: "long" | "short"; marginUsdc: number | null; leverage: number | null; note: string; price: number } | null;
}

/** A page of calls or posts, newest first, with counts over the whole table (`matching`: the filters). */
export interface ContentPage<T> {
  total: number;
  hidden: number;
  matching: number;
  limit: number;
  offset: number;
  rows: T[];
}

export interface SocialCaller {
  address: string;
  handle: string | null;
  bio: string | null;
  linkedAccount: string | null;
  createdAt: string;
  calls: number;
  posts: number;
  /** Calls and posts of theirs that are hidden. */
  hidden: number;
}

export interface ModerationLogEntry {
  id: number;
  admin: string;
  action: ModerationAction;
  /** `calls:<id>`, `posts:<id>` or a caller identity. */
  target: string;
  reason: string;
  /** The row as it stood before the action. */
  before: Record<string, unknown>;
  createdAt: string;
}

/** A trend's Phoenix market as the admin console edits it (GET /v1/admin/markets). */
export interface TrendMarketView {
  identifier: string;
  symbol: string | null;
  linkedBy: "admin" | "ticker" | null;
  /** The market its ticker matches on its own, if any. */
  auto: string | null;
  /** Markets the trend's name, keywords or summary name. */
  suggestions: string[];
  markets: Array<{ symbol: string; name: string; assetClass: string | null }>;
}
