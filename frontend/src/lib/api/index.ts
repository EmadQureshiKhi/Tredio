import { type ApiScope, type OwnerApproval, type OwnerApprovalAction, type OwnerApprovalRequest, type OwnerChallenge, ownerRequests } from "@tredio/sdk/browser";
import type { ActivationTicket } from "@/lib/account/owner";
import type { PuzzleChallenge } from "@/lib/account/puzzle";
import { api, ApiError } from "./client";
import type { BacktestResult, FollowSettings, RuleInput, Stats } from "./types";

export { ApiError, hasUserToken, setReauth, setUserToken } from "./client";
export type * from "./types";
export type { OwnerApproval, OwnerApprovalRequest };

/** Typed calls to Tredio's API (backend/src/api/app.ts and the route modules), one per endpoint the app uses. */

/**
 * The account owner's approval of one backend request (one wallet or passkey prompt), which the account layer
 * provides. Following, resuming a follow, enabling a rule and linking a caller identity need it;
 * pausing, stopping and unfollowing do not.
 */
export type Approve = (request: OwnerApprovalRequest) => Promise<OwnerApproval>;

export const ownerApprovals = {
  /** A single-use nonce for the signed-in account to approve one action with. */
  challenge: (action: OwnerApprovalAction) => api<OwnerChallenge>("/v1/owner-approvals", { body: { action }, auth: true }),
};

export type SourceName = "lunarcrush" | "bluesky" | "gdelt" | "hn" | "nansen" | "wikipedia";
export interface Reading {
  value: number;
  windowSec: number;
  observedAt: number;
}

export interface Trend {
  /** A trend's id is its identifier (`topic:openai`). */
  id: string;
  identifier: string;
  displayName: string | null;
  summary: string | null;
  assetClass: string;
  status: "active" | "cooling" | "retired" | "none";
  /** Index points, 0 to 100. */
  index: number;
  peakIndex: number;
  createdAt: number;
  updatedAt: number;
  /** The program's trend number (its PDA seed). */
  number: number;
  /** The trading account credited for surfacing it, or null. */
  surfacer: string | null;
  /** SHA-256 (hex) of the AI review's request and response bodies as the listing recorded them (GET /v1/reviews/:hash), or null. */
  reviewRequestHash: string | null;
  reviewResponseHash: string | null;
  /** Ticker of the asset behind the trend, if any. */
  asset: string | null;
  keywords: string[];
  article: string | null;
  ticker: string | null;
  readings: Record<SourceName, Reading | null>;
  /** Why a source has no reading (the trend page only): LunarCrush files the name under another topic, say. */
  unmeasured?: Partial<Record<SourceName, string>>;
  /** Index change over the last 24 hours, percent (list only). */
  change24h?: number | null;
  /** Hourly index values over the last 24 hours (list only). */
  spark?: number[];
  /** Being rotated out to make room: its rounds settle at its last index. */
  rotatingOut?: boolean;
  /** For a trend rotating out: when the registry can retire it (unix seconds), its last update plus the stale window. */
  retiresAt?: number | null;
}

export interface TrendDetail {
  trend: Trend;
  index: Array<{ t: number; v: number }>;
  history: Array<{ source: SourceName; value: number; observedAt: number }>;
  /** A retired listing whose topic listed again: the live listing's identifier. */
  relistedAs?: string | null;
}

export interface Candidate {
  id: number;
  identifier: string;
  displayName: string;
  summary: string | null;
  assetClass: string;
  keywords: string[];
  source: string;
  /** The credit the source's terms require next to its data (CoinGecko, GeckoTerminal), else null. */
  attribution?: { text: string; url: string } | null;
  surfacer: string;
  status: string;
  createdAt: string;
  /** Place in the oracle's queue (1 lists first), or null while it has no usable reading. */
  queue?: number | null;
  signal?: { label: string; count: number | null; unit: string | null } | null;
  readings?: { mentions: number | null; bluesky: number | null; wikipedia: number | null; news: number | null; hn: number | null };
  spark?: number[];
  heating?: number | null;
  watchers?: number;
  pick?: boolean;
}

export interface Radar {
  slots?: { live: number; max: number };
  candidates: Candidate[];
}

export type AlertKind = "rise" | "drop" | "above" | "below";

export interface AttentionAlert {
  id: number;
  /** The topic's base identifier: an alert follows the topic across listings. */
  trend: string;
  identifier: string | null;
  name: string;
  kind: AlertKind;
  changePct: number | null;
  windowMin: number | null;
  level: number | null;
  createdAt: string;
  lastFiredAt: string | null;
  firedCount: number;
}

export type NewAlert = { trend: string; kind: "rise" | "drop"; changePct: number; windowMin: number } | { trend: string; kind: "above" | "below"; level: number };

export const alerts = {
  list: () => api<{ alerts: AttentionAlert[]; max: number }>("/v1/alerts", { auth: true }),
  create: (a: NewAlert) => api<{ alert: AttentionAlert; alreadyPast: boolean }>("/v1/alerts", { body: a, auth: true }),
  remove: (id: number) => api<{ removed: number }>(`/v1/alerts/${id}`, { method: "DELETE", auth: true }),
};

export const trends = {
  list: (all = false) => api<{ lastRunId: number; trends: Trend[] }>(`/v1/trends${all ? "?all=1" : ""}`),
  get: (identifier: string) => api<TrendDetail>(`/v1/trends/${encodeURIComponent(identifier)}`),
  upcoming: () => api<Radar>("/v1/candidates"),
  watching: () => api<{ ids: number[] }>("/v1/candidates/watching", { auth: true }),
  watch: (id: number, on: boolean) => api<{ watching: boolean }>(`/v1/candidates/${id}/watch`, { method: on ? "POST" : "DELETE", auth: true }),
  thread: (identifier: string) => api<{ posts: Post[]; calls: Call[] }>(`/v1/trends/${encodeURIComponent(identifier)}/thread`),
  market: (identifier: string) => api<{ market: MarketContext | null }>(`/v1/trends/${encodeURIComponent(identifier)}/market`),
};

/**
 * The trend's matching market on Phoenix (perpetuals on Solana mainnet), read only: Tredio shows its
 * price beside the attention index and never trades there.
 */
export interface MarketContext {
  venue: "phoenix";
  /** Phoenix's site, for the link out. */
  site: string;
  /** How the trend was matched: an admin chose it, or its ticker names it. */
  linkedBy: "admin" | "ticker";
  symbol: string;
  name: string;
  assetClass: string | null;
  logo: string | null;
  markPrice: number;
  prevDayMarkPrice: number | null;
  /** The change over the last day as a fraction (0.012 is 1.2%). */
  change24h: number | null;
  /** Funding paid by longs over eight hours, in percent, and annualized in percent. */
  fundingRate8h: number | null;
  fundingAnnualized: number | null;
  openInterestUsd: number | null;
  volume24hUsd: number | null;
  at: number;
  /** Hourly mark-price closes over the last week, oldest first. */
  candles: Array<{ t: number; c: number }>;
}

/** The AI review a listing recorded, by its hash. */
export interface Review {
  requestHash: string;
  responseHash: string;
  provider: string;
  model: string;
  /** The exact request body sent and response body received: SHA-256 of each is on chain. */
  request: string;
  response: string;
  createdAt: string;
}
export const reviews = {
  get: (hash: string) => api<Review>(`/v1/reviews/${hash.toLowerCase()}`),
};

export interface LinkResult {
  requestId: number;
  status: "approved" | "pending" | "rejected" | "live" | "failed";
  identifier?: string;
  displayName?: string;
  summary?: string;
  reason: string;
  firstSurfacer?: boolean;
}
export const links = {
  /** Signed in only: the proposer (and first curator, if it lists) is the signed-in account. */
  propose: (url: string) => api<LinkResult>("/v1/links", { body: { url }, auth: true }),
};

export interface StoredRule {
  id: number;
  owner: string;
  rule: RuleInput;
  /** Which rule exactly: backtests and approvals to enable name it. */
  ruleHash: string;
  status: "draft" | "enabled" | "paused" | "stopped";
  statusReason: string | null;
  route: "api" | "session";
  backtestId: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface RulePosition {
  id: string;
  market: string;
  side: "long" | "short";
  status: string;
  size: number;
  entry_price: number | null;
  margin_usdc: number;
  leverage: number;
  opened_at: string | null;
  closed_at: string | null;
  exit_price: number | null;
  pnl_usdc: number | null;
  fees_usdc: number;
  close_reason: string | null;
}

export interface RuleDetail {
  rule: StoredRule;
  stats: Stats;
  equity: Array<{ t: number; v: number }>;
  positions: RulePosition[];
  audit: Array<{ id: string; at: string; event: string; detail: Record<string, unknown> }>;
  backtest: { id: number; createdAt: string; stats: Stats; warnings: string[] } | null;
}

/** Autopilot's grant as the API records it: a session on the account for the executor's key. */
export interface Grant {
  sessionKey: string;
  status: "pending" | "active" | "revoked" | "expired";
  validUntil: number;
  /** Session action bits. */
  allowed: number;
  actions: string[];
  /** USDC (6 decimals) the session may move per UTC day. */
  dailyCap: string;
}

/** What Autopilot asks for: the executor's key, the actions it needs and the longest grant. */
export interface GrantTerms {
  sessionKey: string;
  allowed: number;
  actions: string[];
  maxDays: number;
}

export interface Follow {
  id: number;
  follower: string;
  /** The trading account (or `signals:<identity>` channel) the follow copies. */
  leader: string;
  settings: FollowSettings;
  status: "active" | "paused" | "stopped";
  statusReason: string | null;
  createdAt: string;
}

/** A trend's attention perp Autopilot trades. */
export interface AttentionMarketRow {
  identifier: string;
  number: number;
  status: "active" | "cooling";
  index: number;
  updatedAt: number;
  maxLeverage: number;
}

/** A trader to copy, by realized PnL in USDC (backend TraderRow plus Autopilot followers). */
export interface CopyLeaderRow extends RecordFields {
  account: string;
  /** The account's on-chain label: 2 for the team's demo traders. */
  label?: AccountLabel;
  realizedPnlUsdc: number;
  volumeUsdc: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  followers: number;
}

/**
 * Whether a trader has the record the rankings ask for (the SDK's RANKED): enough closed trades on
 * enough days, with enough volume, mostly with unrelated accounts. Below it they list after the
 * ranked ones with what they still need.
 */
export interface RecordFields {
  activeDays: number;
  ranked: boolean;
  needs: Array<{ what: "closedTrades" | "activeDays" | "volumeUsdc"; have: number; need: number }>;
  /** Most of its book volume was with accounts opened from its own network. */
  related: boolean;
}

export const autopilot = {
  performance: (owner: string) => api<{ owner: string; stats: Stats; equity: Array<{ t: number; v: number }>; followers: number }>(`/v1/autopilot/performance/${encodeURIComponent(owner)}`),
  backtest: (rule: RuleInput, days: number) => api<{ id: number; ruleHash: string; result: BacktestResult & { resolutionSec: number; trendId: string | null } }>("/v1/autopilot/backtests", { body: { rule, days }, auth: true }),
  rules: () => api<{ rules: StoredRule[] }>("/v1/autopilot/rules", { auth: true }),
  rule: (id: number) => api<RuleDetail>(`/v1/autopilot/rules/${id}`, { auth: true }),
  create: (rule: RuleInput) => api<{ rule: StoredRule }>("/v1/autopilot/rules", { body: { rule }, auth: true }),
  update: (id: number, rule: RuleInput) => api<{ rule: StoredRule }>(`/v1/autopilot/rules/${id}`, { method: "PUT", body: { rule }, auth: true }),
  /** Pausing or stopping: no prompt. */
  setStatus: (id: number, status: "paused" | "stopped") => api<{ rule: StoredRule }>(`/v1/autopilot/rules/${id}/status`, { body: { status }, auth: true }),
  /** Enabling or resuming: the passkey approves exactly this rule first. */
  enable: async (rule: Pick<StoredRule, "id" | "ruleHash">, approve: Approve) => {
    const approval = await approve(ownerRequests.enableRule(rule.id, rule.ruleHash));
    return api<{ rule: StoredRule }>(`/v1/autopilot/rules/${rule.id}/status`, { body: { status: "enabled", ruleHash: rule.ruleHash, approval }, auth: true });
  },
  grant: () => api<{ grant: Grant | null }>("/v1/autopilot/grant", { auth: true }),
  terms: () => api<GrantTerms>("/v1/autopilot/grant/terms"),
  /** Records the grant the owner is about to make on chain; the answer is the session to grant. */
  requestGrant: (dailyCap: bigint, validDays: number) =>
    api<{ session: { session: string; expires: number; allowed: number; dailyCap: string } }>("/v1/autopilot/grant", { body: { dailyCap: dailyCap.toString(), validDays }, auth: true }),
  markets: () => api<{ markets: AttentionMarketRow[] }>("/v1/autopilot/markets"),
  // Demo traders included, each tagged by its label.
  leaders: () => api<{ leaders: CopyLeaderRow[] }>("/v1/autopilot/leaders?demo=1"),
  confirmGrant: () => api<{ grant: Grant }>("/v1/autopilot/grant/confirm", { body: {}, auth: true }),
  follows: () => api<{ follows: Follow[] }>("/v1/follows", { auth: true }),
  /** Following or changing caps: the passkey approves the leader and these settings first. */
  follow: async (leader: string, settings: FollowSettings, approve: Approve) => {
    const approval = await approve(ownerRequests.follow(leader, settings));
    return api<{ follow: Follow }>("/v1/follows", { body: { leader, settings, approval }, auth: true });
  },
  resumeFollow: async (id: number, approve: Approve) => {
    const approval = await approve(ownerRequests.resumeFollow(id));
    return api<{ ok: true }>(`/v1/follows/${id}/status`, { body: { status: "active", approval }, auth: true });
  },
  setFollowStatus: (id: number, status: "paused" | "stopped") => api<{ ok: true }>(`/v1/follows/${id}/status`, { body: { status }, auth: true }),
};

export interface Call {
  id: number;
  caller: string;
  handle?: string | null;
  identifier?: string;
  direction: "up" | "down";
  horizon_sec: number;
  note: string | null;
  called_at: number;
  opening_index: number;
  resolves_at: number;
  closing_index: number | null;
  outcome: "open" | "hit" | "miss" | "void";
  /** The on-chain label of the caller's linked account: 2 for the team's demo traders. */
  label?: AccountLabel;
}

export interface CallCreated {
  id: number;
  caller: string;
  identifier: string;
  direction: "up" | "down";
  horizonSec: number;
  openingIndex: number;
  calledAt: number;
  resolvesAt: number;
}

export interface Post {
  id: number;
  caller: string;
  handle: string | null;
  body: string;
  reply_to: number | null;
  call_id: number | null;
  created_at: string;
  label?: AccountLabel;
}

export interface CallerRow {
  /** The caller identity: an Ed25519 public key as a base58 address. */
  address: string;
  handle: string | null;
  linked_account: string | null;
  label?: AccountLabel;
  hits: number;
  misses: number;
  open: number;
  resolved: number;
  hitRate: number;
  score: number;
  /** Days the linked trading account traded on. */
  activeDays: number;
  /** Enough resolved calls and a linked account that traded on enough days (the SDK's RANKED_CALLER). */
  ranked: boolean;
  needs: Array<{ what: "resolvedCalls" | "linkedAccount" | "activeDays"; have: number; need: number }>;
}

export interface CallerProfileView {
  caller: { address: string; handle: string | null; bio: string | null; linked_account: string | null; created_at: string; label?: AccountLabel };
  /** Over every call the caller made (as the leaderboard counts them); `calls` is the newest 100. */
  stats: CallerRecord & { total: number };
  calls: Call[];
}

/** A caller's track record: resolved calls are hits and misses (voids do not count). */
export interface CallerRecord {
  hits: number;
  misses: number;
  open: number;
  resolved: number;
  hitRate: number;
  score: number;
}

export const social = {
  call: (body: { caller: string; identifier: string; direction: "up" | "down"; horizonSec: number; note: string; issuedAt: number; signature: string }) => api<{ call: CallCreated }>("/v1/calls", { body }),
  post: (body: { caller: string; identifier: string; body: string; replyTo: number | null; callId: number | null; issuedAt: number; signature: string }) => api<{ post: { id: number } }>("/v1/posts", { body }),
  leaderboard: () => api<{ callers: CallerRow[] }>("/v1/callers/leaderboard"),
  /** A caller's profile; no profile yet throws a 404 ApiError (asked as optional, so the browser logs no failed request). */
  caller: async (idOrHandle: string) => {
    const r = await api<CallerProfileView | { caller: null }>(`/v1/callers/${encodeURIComponent(idOrHandle)}?optional=1`);
    if (!r.caller) throw new ApiError(404, "no such caller");
    return r as CallerProfileView;
  },
  profile: (body: { caller: string; handle: string; bio: string; issuedAt: number; signature: string }) => api<{ caller: { address: string; handle: string; bio: string } }>("/v1/callers/me", { method: "PUT", body }),
  /** Linking: the caller identity signs, and the account's passkey approves (one prompt). */
  link: async (body: { identity: string; account: string; issuedAt: number; identitySignature: string }, approve: Approve) => {
    const approval = await approve(ownerRequests.linkIdentity(body.identity));
    return api<{ caller: string; linkedAccount: string }>("/v1/callers/link", { body: { ...body, approval } });
  },
  identitySession: (identity: string, issuedAt: number, signature: string) => api<{ token: string; identity: string; expiresAt: number }>("/v1/identity/session", { body: { identity, issuedAt, signature } }),
};

/** A paid signals channel: a caller identity linked to the account it is paid to and commits from. */
export interface SignalChannel {
  leader: string;
  /** The follow leader id for copying it: `signals:<identity>`. */
  leaderId?: string;
  handle: string | null;
  account: string | null;
  label?: AccountLabel;
  /** USDC, atomic (6 decimals), for one period of early access. */
  price_usdc: string;
  period_days: number;
  reveal_delay_sec: number;
  signals?: number;
  last?: number | null;
}

/** A signal as the feed lists it: sealed until `revealAt`, then also in the clear. */
export interface SignalItem {
  id: number;
  leader: string;
  handle: string | null;
  epoch: number;
  iv: string;
  ciphertext: string;
  /** SHA-256 of the signed message, committed on chain in `commitTx`'s USDC memo before anyone could read it. */
  commitment: string;
  signature: string;
  commitTx: string;
  issuedAt: number;
  committedAt: number;
  revealAt: number;
  signal: SignalBody | null;
}

export interface SignalBody {
  leader: string;
  kind: "open" | "close";
  market: string;
  side: "long" | "short";
  marginUsdc: number | null;
  leverage: number | null;
  note: string;
  issuedAt: number;
  price: number;
}

export const signals = {
  channels: () => api<{ channels: SignalChannel[] }>("/v1/signals/channels"),
  feed: (leader?: string, limit = 50) => api<{ now: number; signals: SignalItem[] }>(`/v1/signals?limit=${limit}${leader ? `&leader=${leader}` : ""}`),
  /** The viewing keys the signed-in account holds for a channel (402 without early access). */
  keys: (leader: string) => api<{ leader: string; expiresAt: number | null; keys: Array<{ epoch: number; key: string }> }>(`/v1/signals/${leader}/keys`, { auth: true }),
  access: (leader: string) => api<{ leader: string; expiresAt: number | null; active: boolean }>(`/v1/signals/${leader}/access`, { auth: true }),
  /** Claims early access with the transaction that deposited the price into the leader's account, with the access memo. */
  claim: (leader: string, tx: string) => api<{ leader: string; startsAt: number; expiresAt: number }>(`/v1/signals/${leader}/access`, { body: { tx }, auth: true }),
  setChannel: (body: { caller: string; priceUsdc: string; periodDays: number; revealDelaySec: number; issuedAt: number; signature: string }) => api<{ channel: SignalChannel }>("/v1/signals/channel", { method: "PUT", body }),
  /** The API commits the signal's hash on chain (an SPL Memo it sends) before storing it. */
  publish: (body: { caller: string; signal: { kind: "open" | "close"; market: string; side: "long" | "short"; marginUsdc?: number; leverage?: number; note: string }; issuedAt: number; signature: string }) =>
    api<{ signal: { id: number; commitment: string; commitTx: string; committedAt: number; revealAt: number; epoch: number } }>("/v1/signals", { body }),
};

export interface VaultItem {
  kind: "strategy" | "note";
  item_id: string;
  ciphertext: string;
  iv: string;
  version: number;
  updated_at: string;
}
export const vault = {
  list: (token: string, kind?: "strategy" | "note") => api<{ items: VaultItem[] }>(`/v1/vault${kind ? `?kind=${kind}` : ""}`, { token }),
  put: (token: string, kind: "strategy" | "note", id: string, item: { ciphertext: string; iv: string; version: number }) => api<{ ok: true; version: number }>(`/v1/vault/${kind}/${id}`, { method: "PUT", body: item, token }),
  remove: (token: string, kind: "strategy" | "note", id: string) => api<{ ok: true }>(`/v1/vault/${kind}/${id}`, { method: "DELETE", token }),
};

export const push = {
  vapid: () => api<{ publicKey: string }>("/v1/push/vapid"),
  subscribe: (sub: { endpoint: string; keys: { p256dh: string; auth: string }; topics?: string[] }) => api<{ ok: true }>("/v1/push/subscriptions", { body: sub, auth: true }),
  /** `token` names the account when the app has already let go of it (signing out). */
  unsubscribe: (endpoint: string, token?: string) => api<{ ok: true }>("/v1/push/subscriptions", { method: "DELETE", body: { endpoint }, ...(token ? { token } : { auth: true }) }),
};

/** A key a service sends from, with its SOL, as the status page shows the fleet. */
export interface FleetWallet {
  service: string;
  label: string;
  address: string;
  /** SOL; null when the service did not say. */
  sol: number | null;
  explorer: string;
}

/** The public status (backend/src/status.ts). */
export interface SystemStatus {
  ok: boolean;
  cluster: "devnet" | "mainnet";
  /** `issue`: why a down service is down, in a few words; `startedAt`: when its process started (unix seconds). */
  services: Array<{ name: string; ok: boolean; latencyMs: number | null; issue?: string | null; startedAt?: number | null }>;
  /** The oracle: freshness, the registry's signer set and the threshold of signatures a report needs. */
  oracle: { ok: boolean; lastUpdateAgeSec: number | null; lastRunId: string | null; staleTrends: number; /** Live trends held for want of a second live source (older APIs omit it). */ heldTrends?: number; signers: string[]; threshold: number | null };
  chain: { ok: boolean; ageSec: number | null; slot: number | null };
  /** Trading accounts by who runs them, from Tredio's indexer: people, the house market maker, the team's demo traders and test accounts (null without the indexer; older APIs omit it). */
  accounts?: { people: number; house: number; demo: number } | null;
  programs: Array<{ name: string; address: string; explorer: string }>;
  usdcMint: string;
  aiReviews: boolean;
  fleet: FleetWallet[];
  at: number;
}
export const system = {
  /** The system status; a 503 still carries the status body, which names what is down. */
  status: () =>
    api<SystemStatus>("/v1/status?soft=1").catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 503 && e.body && typeof e.body === "object" && "services" in e.body) return e.body as SystemStatus;
      throw e;
    }),
};

/** 0 a person, 1 the team's house liquidity, 2 the team's demo traders (backend/src/indexer.ts). */
export type AccountLabel = 0 | 1 | 2;

/** History from Tredio's indexer (backend/src/indexer.ts). */
export interface AccountHistory {
  account: string;
  kind: "wallet" | "passkey" | null;
  isPasskey: boolean;
  wallet: string | null;
  label: AccountLabel;
  createdAt: number | null;
  firstSeenAt: number;
  lastActiveAt: number | null;
  outcomeHoldingCount: number;
  coinHoldingCount: number;
  perpOpenPositionCount: number;
  openOrderCount: number;
  curationClaimableUsdc: number;
  stats: {
    volumeUsdc: number;
    realizedPnlUsdc: number;
    perProduct: { outcome: number; perp: number; coin: number };
    feesPaidUsdc: number;
    tradeCount: number;
    closedTrades: number;
    wins: number;
    losses: number;
    winRate: number;
    bestTradeUsdc: number | null;
    worstTradeUsdc: number | null;
    liquidations: number;
  };
}

export interface ActivityItem {
  kind: "perp" | "coin" | "outcome";
  identifier: string | null;
  label: string;
  side: string;
  status: string;
  amountUsdc: number | null;
  pnlUsdc: number | null;
  entry: number | null;
  exit: number | null;
  at: number;
  /** The transaction signature that recorded it, and its explorer page. */
  tx: string | null;
  explorer: string | null;
}

/** A series the indexer says the account holds or held, with its average-cost book (raw, 6 decimals). */
export interface IndexedOutcomeHolding {
  series: number;
  trend: string | null;
  window: number;
  openedAt: number;
  expiry: number;
  openingIndex: number;
  outcome: "open" | "up" | "down" | "void";
  settlementIndex: number | null;
  upBalance: string;
  downBalance: string;
  upPosition: string;
  downPosition: string;
  upCostBasis: string;
  downCostBasis: string;
  upRealizedPnl: string;
  downRealizedPnl: string;
  upUpdatedAt: number;
  downUpdatedAt: number;
}

export interface TraderRow extends RecordFields {
  account: string;
  label: AccountLabel;
  realizedPnlUsdc: number;
  volumeUsdc: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRate: number;
}

export interface TrendStats {
  volumeUsdc: number;
  volume24hUsdc: number;
  tradeCount: number;
  traderCount: number;
  holderCount: number;
  perpLongOpenInterestUsdc: number;
  perpShortOpenInterestUsdc: number;
  perpOpenPositionCount: number;
  curationEarnedUsdc: number;
  coin: { stage: string; spotUsdc: number; reserveUsdc: number; graduatedAt: number | null } | null;
}

/** The account as it stands on chain (`/v1/accounts/:a/onchain`). */
export interface OnchainAccount {
  address: string;
  kind: "wallet" | "passkey";
  wallet: string | null;
  passkey: string | null;
  label: AccountLabel;
  usdc: string;
  createdAt: number;
  sessions: Array<{ key: string; expires: number; active: boolean; allowed: number; dailyCap: string; autopilot: boolean }>;
}

/** A resting book order the indexer keeps for an account. */
export interface IndexedOrder {
  series: number;
  seq: number;
  side: "up" | "down";
  dir: "buy" | "sell";
  /** Price in thousandths of a USDC (1 to 999). */
  tick: number;
  size: string;
  remaining: string;
  placedAt: number;
  tx: string;
  explorer: string;
}

export const history = {
  /** An account's record; no activity yet throws a 404 ApiError (asked as optional, so the browser logs no failed request). */
  account: async (account: string) => {
    const r = await api<{ account: AccountHistory | null }>(`/v1/accounts/${encodeURIComponent(account)}?optional=1`);
    if (!r.account) throw new ApiError(404, "no activity yet");
    return { account: r.account };
  },
  onchain: (account: string) => api<{ account: OnchainAccount | null }>(`/v1/accounts/${encodeURIComponent(account)}/onchain`),
  activity: (account: string, limit = 50) => api<{ items: ActivityItem[] }>(`/v1/accounts/${encodeURIComponent(account)}/activity?limit=${limit}`),
  outcomes: (account: string) => api<{ holdings: IndexedOutcomeHolding[] }>(`/v1/accounts/${encodeURIComponent(account)}/outcomes`),
  orders: (account: string) => api<{ orders: IndexedOrder[] }>(`/v1/accounts/${encodeURIComponent(account)}/orders`),
  traders: () => api<{ traders: TraderRow[] }>("/v1/leaderboard/traders"),
  /** Null until the listing has traded. */
  trend: (identifier: string) => api<{ stats: TrendStats | null }>(`/v1/trends/${encodeURIComponent(identifier)}/stats`),
};

/** How USDC reaches a trading account on this cluster (`/v1/deposits/info`). */
export interface DepositInfo {
  cluster: "devnet" | "mainnet";
  usdcMint: string;
  decimals: number;
  faucet: { program: string; dailyLimit: string } | null;
  how: string;
}
export const deposits = {
  info: () => api<DepositInfo>("/v1/deposits/info"),
};

/** The Mainnet waitlist. The answer is the same for a new email and a listed one. */
export const waitlist = {
  join: (body: { email: string; account: string | null; consent: true; website: string }) => api<{ ok: true }>("/v1/waitlist", { body: { ...body, source: "app" } }),
};

/** Devnet USDC comes from the faucet program: a wallet draws up to the daily limit each UTC day (`/v1/faucet`). */
export interface FaucetInfo {
  available: boolean;
  program?: string;
  mint?: string;
  /** Raw USDC a wallet may draw per UTC day. */
  dailyLimit?: string;
  wallet?: string;
  drawnToday?: string;
  leftToday?: string;
}
export const faucet = {
  info: (wallet?: string) => api<FaucetInfo>(`/v1/faucet${wallet ? `?wallet=${encodeURIComponent(wallet)}` : ""}`),
};

/**
 * Sign-up: the sponsor pays for a new account only with the API's ticket for its owner, and the API
 * signs one only for a solved sign-up puzzle (lib/account/puzzle.ts). `ticket` is null when the API
 * has no ticket key (a local setup), so the owner pays the account's rent itself; `challenge` is
 * null when the API asks for no puzzle. Refusals (sign-up caps, an account that exists) throw with
 * the API's message; a 428 carries a fresh challenge in its body.
 */
export const activation = {
  challenge: async (owner: { wallet: string } | { passkey: string }): Promise<PuzzleChallenge | null> => {
    try {
      return await api<PuzzleChallenge>("/v1/activation-challenge", { body: owner });
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || (e.status === 503 && /not configured/.test(e.message)))) return null;
      throw e;
    }
  },
  ticket: async (owner: { wallet: string } | { passkey: string }, puzzle?: { challenge: string; nonces: number[] }): Promise<ActivationTicket | null> => {
    try {
      return await api<ActivationTicket>("/v1/activation-ticket", { body: puzzle ? { ...owner, puzzle } : owner });
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || (e.status === 503 && /not configured/.test(e.message)))) return null;
      throw e;
    }
  },
};

export const auth = {
  /**
   * Sign-in by an active session key or the account's wallet, over `signInMessage` (backend/src/api/user-auth.ts). The token's
   * scopes follow from the key: the app's own session holds every action bit, so it holds every scope.
   */
  session: (body: { account: string; signer: string; issuedAt: number; signature: string }) =>
    api<{ token: string; account: string; signer: string; kind: "wallet" | "session"; allowed: number; scopes: ApiScope[]; expiresAt: number }>("/v1/auth/session", { body }),
  revoke: (token: string) => api<{ ok: true }>("/v1/auth/session/revoke", { body: {}, token }),
};
