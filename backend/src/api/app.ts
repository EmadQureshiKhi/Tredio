import { type Address, address } from "@solana/kit";
import { ALLOWANCE, allowanceOf, apiScopes, faucet as faucetProgram, linksPerDay, METHOD, NO_STANDING, pdas, RANKED, rankingNeeds, readRef, type Standing } from "@tredio/sdk";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import { assess, assessWithoutAi } from "../ai/assess";
import { reviewRoutes } from "../ai/routes";
import { autopilotAdminRoutes, autopilotRoutes } from "../autopilot/routes";
import type { AutopilotService } from "../autopilot/service";
import type { AutopilotStore } from "../autopilot/store";
import type { Ai } from "../ai/providers";
import type { KeyRing } from "../budget";
import type { ChainReader, ChainTrend } from "../chain";
import type { Collector } from "../collector";
import { txUrl } from "../deployment";
import { checkEnclave, EnclaveCache } from "../enclave";
import type { IndexHistory } from "../history";
import { isPushEndpoint, type Push, TOPICS, type Topic } from "../notify/push";
import { moderationRoutes } from "../social/moderation";
import { openStoredSignal, signalAccessActive, signalsRoutes } from "../signals/routes";
import { type MemoSender, readTransaction } from "../signals/chain";
import { socialRoutes } from "../social/routes";
import { heldTrends, parseServices, readingKeys, serviceDetails, status } from "../status";
import { AccountKeys, ChainUnavailableError, issueUserToken, SIGNER_CHECK_TTL_MS, SignInError, type UserVars, userAuth } from "./user-auth";
import { UsedSignatures } from "./used-signatures";
import { type OwnerReader, ownerApprovalRoutes, OwnerApprovals } from "./owner-approval";
import { type AccountReader, isSolanaAddress } from "./solana-auth";
import type { Config } from "../config";
import { ASSET_CLASSES, assetClassOf, baseOf, defaultName, isNormalized, liveListingOf, tickerOf } from "../identifiers";
import { type BlinkChain, blinkRoutes, SolanaBlinkChain } from "./blinks";
import { LinkError, resolveLink } from "../links";
import type { Log } from "../log";
import { autoSymbol, PHOENIX_SITE, type Phoenix, suggestSymbols } from "../markets/phoenix";
import { type Radar, SOURCE_ATTRIBUTION } from "../radar";
import { communityPicks, mentionsOf, type QueueOptions, rankQueue } from "../queue";
import { readingsOf, signalOf, SPARK_HOURS, SPARK_SOURCES, sparkOf } from "../radar-view";
import { replacementFirst } from "../rotation";
import type { Jobs } from "../jobs";
import type { Gdelt } from "../sources/gdelt";
import type { Fetch } from "../sources/http";
import { type Candidate, type CandidateStatus, type Reading, type Rotation, SOURCES, type SourceName, type Store, type TrendMeta } from "../store";
import { ADMIN_SESSION_SEC, adminAuth, bearer, issueSession, tokenExpiry, tokenHash } from "./admin-auth";
import { byIp, rateLimit } from "./rate-limit";
import { rpcRelayRoutes } from "./rpc-relay";
import { SponsoredTokenAccounts, sponsoredTokenAccountRoutes } from "./sponsored-token-accounts";
import { adminTermsEdit } from "../admin-terms";
import type { IndexerReader } from "../indexer";
import { depositRoutes } from "../deposits/routes";
import { type ActivationTickets, activationTicketRoutes } from "../activation/tickets";
import { OracleLog } from "../oracle-log";
import { waitlistAdminRoutes, waitlistRoutes } from "../waitlist/routes";
import type { LunarcrushStatus } from "../sources/lunarcrush";
import type { SystemMonitor } from "../system";
import { type Alert, type Alerts, MAX_ALERTS } from "../alerts";
import { x402Routes } from "../x402/routes";
import type { FacilitatorClient } from "@x402/core/server";

// #mainnet: this file reads the cluster (devnet or mainnet) from the config; MAINNET.md lists what changes.

/** Topics one account can wait on at once (each wait also counts toward community picks). */
const MAX_WATCHES = 25;

export interface AppDeps {
  cfg: Config;
  store: Store;
  chain: ChainReader;
  collector: Collector;
  radar: Radar;
  ai: Ai;
  gdelt: Gdelt;
  /** Keyless sources whose rate-limit state health reports. */
  feeds?: {
    bluesky?: { available: boolean } | null;
    hn?: { available: boolean } | null;
    coingecko?: { http: { available: boolean } } | null;
    geckoterminal?: { http: { available: boolean } } | null;
    /** Fallback traffic this month against its cap. */
    proxyFallback?: { stats: { month: string; bytes: number; capBytes: number; requests: number } } | null;
  };
  /** API budgets; `ai` is the daily allowance of AI provider requests the radar and links share. */
  rings: { nansen: KeyRing | null; ai?: KeyRing | null };
  /** LunarCrush's allowance as the client last read it, or null without a key (health only; never a call). */
  lunarcrush?: (() => LunarcrushStatus) | null;
  jobs: Jobs;
  /** HMAC key for admin session tokens. */
  adminSessionSecret: string;
  history: IndexHistory;
  autopilot: { store: AutopilotStore; service: AutopilotService };
  push: Push;
  /** Sends the memos that commit paid signals; null leaves signals off. */
  memo?: Pick<MemoSender, "send"> | null;
  /** Solana Actions: what the Blink routes read from the chain (tests give fixed answers); null turns the routes off. */
  blinks?: BlinkChain | null;
  /** Tests: the x402 facilitator instead of the configured URL. */
  facilitator?: FacilitatorClient | null;
  /** Signs the program's activation tickets; null when no ticket key is configured. */
  tickets?: ActivationTickets | null;
  /** Tredio's own indexer (apps/indexer); null when it is not configured. */
  indexer?: IndexerReader | null;
  /** Attention alerts (alerts.ts); absent, the routes answer 503. */
  alerts?: Alerts | null;
  /** The admin system view (GET /v1/admin/system); null turns it off. */
  system?: SystemMonitor | null;
  /** Read-only price context from Phoenix (markets/phoenix.ts); null leaves trend pages without it. */
  phoenix?: Phoenix | null;
  /** The oracle's recent reports and listings for the admin console; by default read from the chain. */
  oracleLog?: Pick<OracleLog, "view"> | null;
  log: Log;
  fetchImpl?: Fetch;
  now?: () => number;
}

const readings = (r: Partial<Record<SourceName, Reading>> | undefined) =>
  Object.fromEntries(SOURCES.map((s) => [s, r?.[s] ? { value: r[s]!.value, windowSec: r[s]!.windowSec, observedAt: r[s]!.observedAt } : null]));

/**
 * Readings as the oracle's signers read them, each with what it counted (`ref`: its terms and its
 * exact window), so a signer can count it again. A Wikipedia reading is stamped at the end of the
 * UTC day it counted and names its article and project. A reading stored without a ref (before
 * refs were recorded) goes without one, and signers count it as unverified.
 */
export function oracleReadings(r: Partial<Record<SourceName, Reading>> | undefined) {
  return Object.fromEntries(
    SOURCES.map((s) => {
      const x = r?.[s];
      if (!x) return [s, null];
      const day = typeof x.ref?.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x.ref.day) ? Date.parse(`${x.ref.day}T00:00:00Z`) / 1000 : null;
      if (s === "wikipedia" && x.ref && day !== null) {
        return [s, { value: x.value, windowSec: x.windowSec, observedAt: day + 86_400, ref: { article: x.ref.article, project: x.ref.project, from: day, to: day + 86_400 } }];
      }
      const ref = readRef(x.ref);
      return [s, { value: x.value, windowSec: x.windowSec, observedAt: x.observedAt, ...(ref ? { ref } : {}) }];
    }),
  );
}

function trendJson(t: ChainTrend, meta: TrendMeta | undefined, latest: Partial<Record<SourceName, Reading>> | undefined) {
  return {
    id: t.id,
    identifier: t.identifier,
    /** The program's trend number (its PDA seed). */
    number: t.number,
    /** The registry slot it holds (instructions name a trend by slot and number), or null once a later listing took the slot. */
    slot: t.slot,
    displayName: meta?.displayName ?? null,
    summary: meta?.summary ?? null,
    assetClass: ASSET_CLASSES[t.assetClass] ?? "topic",
    status: t.status.toLowerCase(),
    index: t.index,
    peakIndex: t.peakIndex,
    /** When it was listed (unix seconds): the slot's `created_at`, its listing's observation time, which decides the scale its index is measured on (`pnpm recompute`). */
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    /** The trading account credited for surfacing it, or null. */
    surfacer: t.surfacer,
    /** SHA-256 of the AI review's request and response bodies as the listing recorded them (GET /v1/reviews/<hash>), or null. */
    reviewRequestHash: t.reviewRequestHash,
    reviewResponseHash: t.reviewResponseHash,
    /** Ticker of the asset behind the trend, if any. */
    asset: t.asset,
    keywords: meta?.keywords ?? [],
    article: meta?.article ?? null,
    ticker: meta?.ticker ?? null,
    readings: readings(latest),
  };
}

function candidateJson(c: Candidate, full: boolean) {
  return {
    id: c.id,
    identifier: c.identifier,
    displayName: c.displayName,
    summary: c.summary,
    assetClass: ASSET_CLASSES[c.assetClass] ?? "topic",
    keywords: c.keywords,
    article: c.article,
    ticker: c.ticker,
    source: c.source,
    /** Credit the source's terms require next to its data (CoinGecko, GeckoTerminal), else null. */
    attribution: SOURCE_ATTRIBUTION[c.source] ?? null,
    surfacer: c.surfacer,
    status: c.status,
    createdAt: c.createdAt.toISOString(),
    reviewRequestHash: c.reviewRequestHash,
    reviewResponseHash: c.reviewResponseHash,
    ...(full ? { confidence: c.confidence, ai: c.ai, sourceRef: c.sourceRef, decidedBy: c.decidedBy, updatedAt: c.updatedAt.toISOString() } : {}),
  };
}

const decisionBody = z.object({
  decision: z.enum(["approve", "reject"]),
  identifier: z.string().refine(isNormalized, "identifiers use a-z, 0-9 and :._- only").optional(),
  displayName: z.string().min(1).max(40).optional(),
  keywords: z.array(z.string().min(1).max(60)).min(1).max(5).optional(),
  article: z.string().max(200).nullable().optional(),
  summary: z.string().max(140).optional(),
});

const linkBody = z.object({
  url: z.string().min(8).max(2048),
  /** Optional: the signed-in account is the surfacer, and a different one is refused. */
  surfacer: z.string().refine(isSolanaAddress, "surfacer must be a trading account address").optional(),
});

/** The "check keys" action spends a credit per key, so it runs at most this often. */

const signInBody = z.object({
  account: z.string().refine(isSolanaAddress, "account: a trading account address"),
  signer: z.string().refine(isSolanaAddress, "signer: the wallet or session key's address"),
  issuedAt: z.number().int(),
  /** Ed25519 signature over `signInMessage` (base64 or base58). */
  signature: z.string().min(64).max(100),
});

/** The largest request body: the vault's biggest item (64 KiB of ciphertext) plus its JSON. */
export const MAX_BODY_BYTES = 72 * 1024;
/** Pasted links stop once this share of the day's AI budget is spent, keeping the rest for the radar. */
export const LINK_AI_SHARE = 0.5;
export const LINKS_PER_ACCOUNT_PER_DAY = 20;

/** An account's standing as the API answers it: the record, the sponsor's allowance, links a day and what ranking still needs. */
export function standingView(account: string | null, s: Standing) {
  return { account, standing: s, allowance: allowanceOf(s), allowanceTerms: ALLOWANCE, linksPerDay: linksPerDay(s), rankingNeeds: rankingNeeds(s) };
}
/**
 * Sign-ins per client IP per SIGN_IN_WINDOW_MS. Checking a sign-in costs database and chain reads
 * (a session key's permissions, an admin wallet's signature), so an anonymous caller cannot make
 * them unbounded; a real user signs in a few times a day.
 */
export const SIGN_INS_PER_WINDOW = 60;
/** Blink requests per IP a minute: each reads the chain, and a trade request simulates a transaction. */
export const BLINK_REQUESTS_PER_MINUTE = 40;
/** Blink completion callbacks per IP a day: each reads a signature's status for up to 20 s (independent review, round 8). */
export const BLINK_DONE_PER_DAY = 200;
export const SIGN_IN_WINDOW_MS = 600_000;

export function createApp(d: AppDeps): Hono {
  const app = new Hono();
  const now = d.now ?? Date.now;
  const ipLimit = byIp(d.cfg.TRUSTED_PROXY_HOPS);
  // Who may act for an account: its wallet owner, or one of its session keys while active on chain.
  // The Autopilot executor's key never signs in: it trades only through the sessions accounts grant it.
  const readAccount: AccountReader = (a) => d.chain.account(a);
  const executorKey = d.cfg.AUTOPILOT_SESSION_KEY;
  // Every signature that carries only a timestamp (sign-ins, admin requests, signed profiles) is accepted once.
  const used = new UsedSignatures(d.store.sql, now);
  const keys = new AccountKeys(readAccount, async (a, k) => k === executorKey || (await d.autopilot.store.isGrantKey(a, k)), used, SIGNER_CHECK_TTL_MS, now);
  const signedIn = userAuth(d.adminSessionSecret, (h) => d.store.isRevoked(h), keys, now);
  // Follows, enabling rules and identity links also need the owner's approval, not only a session.
  const owner: OwnerReader = async (a) => {
    const v = await d.chain.account(a);
    return v ? (v.kind === 0 ? { wallet: v.wallet, passkey: null } : { wallet: null, passkey: v.passkey }) : null;
  };
  const approvals = new OwnerApprovals(d.store.sql, owner, d.cfg.cluster, d.cfg.deployment.params.passkeyRpId, now);

  // The app and admin origins reach every route; the website reaches only the waitlist form. Pages
  // read Retry-After to say when a refused request may try again, and admin downloads keep their names.
  // Solana Actions (Blinks): any origin may read them, with the Actions headers (blinks.ts). Mounted
  // before the app's CORS, which admits only the app's origins.
  if (d.blinks !== null) {
    const dep = d.cfg.deployment;
    const usdcMint = address(dep.accounts.usdcMint);
    const blinkChain =
      d.blinks ??
      new SolanaBlinkChain(d.chain.rpc, {
        trends: () => d.chain.trends(),
        name: async (id) => {
          const meta = await d.store.trendMeta();
          return meta.get(id)?.displayName ?? meta.get(baseOf(id))?.displayName ?? defaultName(baseOf(id));
        },
        usdcMint,
        lookupTable: dep.accounts.lookupTable ? address(dep.accounts.lookupTable) : null,
        // Raw USDC units, as the deployment records it (#mainnet: no faucet, so 0).
        faucetDailyLimit: d.cfg.cluster === "devnet" ? BigInt(dep.params.faucetDailyLimit ?? 0) : 0n,
        config: address(dep.accounts.config),
        registry: address(dep.accounts.registry),
      });
    app.route(
      "/v1/actions",
      blinkRoutes({ chain: blinkChain, cluster: d.cfg.cluster, registry: address(dep.accounts.registry), usdcMint, appUrl: d.cfg.appUrl, limit: rateLimit(BLINK_REQUESTS_PER_MINUTE, 60_000, (c) => `blink:${ipLimit(c)}`, now), doneLimit: rateLimit(BLINK_DONE_PER_DAY, 86_400_000, (c) => `blink-done:${ipLimit(c)}`, now) }),
    );
  }

  const corsOrigin = (origin: string, c: Context) => (d.cfg.frontendOrigins.includes(origin) || (c.req.path === "/v1/waitlist" && d.cfg.landingOrigins.includes(origin)) ? origin : null);
  app.use("*", cors({ origin: corsOrigin, allowHeaders: ["content-type", "authorization", "x-tredio-account", "x-tredio-timestamp", "x-tredio-nonce", "x-tredio-signature", "payment-signature"], exposeHeaders: ["retry-after", "content-disposition", "payment-required", "payment-response"], maxAge: 600 }));
  if (d.cfg.TRUSTED_PROXY_HOPS === 0) {
    // Behind a proxy with 0 hops, every caller shares the proxy's address and its per-IP limits.
    let warned = false;
    app.use("*", async (c, next) => {
      if (!warned && c.req.header("x-forwarded-for")) {
        warned = true;
        d.log.warn({}, "requests carry X-Forwarded-For but TRUSTED_PROXY_HOPS is 0: if a proxy is in front, every caller shares its address limits; set TRUSTED_PROXY_HOPS to the number of proxies (Caddy in front: 1)");
      }
      await next();
    });
  }
  app.use("*", bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: "request body too large" }, 413) }));
  app.onError((e, c) => {
    d.log.error({ err: e.message, path: c.req.path }, "request failed");
    return c.json({ error: "internal error" }, 500);
  });

  /** The full system picture for operators: budgets, AI providers, RPC health, job outcomes. */
  const healthDetail = async (): Promise<{ ok: boolean } & Record<string, unknown>> => {
    const checks: Record<string, unknown> = {};
    let ok = true;
    try {
      await d.store.sql`SELECT 1`;
      checks.db = "ok";
    } catch (e) {
      ok = false;
      checks.db = e instanceof Error ? e.message : "down";
    }
    try {
      const trends = await d.chain.trends();
      checks.chain = {
        cluster: d.cfg.cluster,
        trends: trends.length,
        live: trends.filter((t) => t.status === "Active" || t.status === "Cooling").length,
        lastRunId: (await d.chain.lastRunId()).toString(),
      };
    } catch (e) {
      ok = false;
      checks.chain = e instanceof Error ? e.message.slice(0, 200) : "down";
    }
    const budget = async (ring: KeyRing | null) => (ring ? { keys: ring.size, leftToday: await ring.leftToday() } : null);
    const lc = d.lunarcrush?.() ?? null;
    checks.budgets = {
      lunarcrush: lc ? { remainingToday: lc.remaining, reserve: lc.reserve, resting: lc.resting?.reason ?? null } : null,
      nansen: await budget(d.rings.nansen),
      ai: await budget(d.rings.ai ?? null),
    };
    checks.ai = { reviews: d.ai.enabled, providers: d.ai.providers.map((p) => p.name) };
    // GDELT is out of the index method (weight 0) and the collector does not read it.
    checks.gdelt = METHOD.gdelt.weight === 0 ? "off" : d.gdelt.available ? "ok" : "resting";
    const state = (available: boolean | undefined) => (available === undefined ? null : available ? "ok" : "resting");
    checks.feeds = {
      bluesky: state(d.feeds?.bluesky?.available),
      hn: state(d.feeds?.hn?.available),
      coingecko: state(d.feeds?.coingecko?.http.available),
      geckoterminal: state(d.feeds?.geckoterminal?.http.available),
      proxyFallback: d.feeds?.proxyFallback?.stats ?? null,
    };
    checks.rpc = d.chain.rpcReport();
    checks.jobs = ok ? await d.store.jobs() : [];
    return { ok, ...checks };
  };

  // Liveness for the platform's deploy check: the process serves (the schema was applied before it
  // listens), without depending on the chain RPC.
  app.get("/live", (c) => c.json({ live: true }));

  // The bare origin names the service and where to look, instead of a 404 for anyone who opens it.
  app.get("/", (c) => c.json({ service: "Tredio API", cluster: d.cfg.cluster, live: true, health: "/health", status: "/v1/status", trends: "/v1/trends", app: "https://app.tredio.bid", docs: "https://tredio.bid/llms.txt" }));

  // Public: up or down, and how fresh the oracle is. The detail is behind admin sign-in.
  app.get("/health", async (c) => {
    const h = await healthDetail();
    const chain = h.chain as { cluster?: string; live?: number; lastRunId?: string } | string;
    return c.json(
      { ok: h.ok, db: h.db === "ok" ? "ok" : "down", chain: typeof chain === "string" ? "down" : { cluster: chain.cluster, live: chain.live, lastRunId: chain.lastRunId } },
      h.ok ? 200 : 503,
    );
  });

  // A trend rotating out is no longer updated, so anyone may retire it once the registry's stale window has passed since its last update.
  const rotationRetiresAt = async (rotation: Rotation | null) => {
    const window = rotation ? await d.chain.staleRetireWindow().catch(() => null) : null;
    return (t: ChainTrend) => (window === null ? null : t.updatedAt + window);
  };

  // App reads.
  app.get("/v1/trends", async (c) => {
    const all = c.req.query("all") === "1";
    const [trends, meta, rotation] = await Promise.all([d.chain.trends(), d.store.trendMeta(), d.store.activeRotation().catch(() => null)]);
    const shown = trends.filter((t) => all || t.status === "Active" || t.status === "Cooling");
    const retiresAt = await rotationRetiresAt(rotation);
    // Readings show once a report that could use them is on chain (each trend's last report), so the
    // API never hands out the next index before the signers have signed it.
    const [latest, summaries] = await Promise.all([d.store.latestAsOf(new Map(shown.map((t) => [baseOf(t.identifier), t.updatedAt]))), d.history.summaries(shown.map((t) => t.id), Math.floor(now() / 1000))]);
    return c.json({
      lastRunId: (await d.chain.lastRunId()).toString(),
      trends: shown.map((t) => {
        const s = summaries.get(t.id);
        return {
          ...trendJson(t, meta.get(t.identifier) ?? meta.get(baseOf(t.identifier)), latest.get(baseOf(t.identifier))),
          change24h: s?.change ?? null,
          spark: s?.spark ?? [],
          rotatingOut: rotation?.identifier === t.identifier,
          retiresAt: rotation?.identifier === t.identifier ? retiresAt(t) : null,
        };
      }),
    });
  });

  app.get("/v1/trends/:identifier", async (c) => {
    const id = c.req.param("identifier").toLowerCase();
    const all = await d.chain.trends();
    const trend = all.find((t) => t.identifier === id);
    if (!trend) return c.json({ error: "no such trend" }, 404);
    const meta = await d.store.trendMeta();
    const base = baseOf(id);
    const since = Math.floor(now() / 1000) - 7 * 86_400;
    // Readings as of the trend's last report (see /v1/trends).
    const [latest, history, index] = await Promise.all([d.store.latestAsOf(new Map([[base, trend.updatedAt]])), d.store.history(base, since, trend.updatedAt), d.history.points(trend.id, since)]);
    // A retired listing whose topic listed again (base.2 to base.9) points to the newest live one.
    const relisted =
      trend.status === "Retired"
        ? all.filter((t) => t.identifier !== id && baseOf(t.identifier) === base && t.status !== "Retired").sort((a, b) => b.createdAt - a.createdAt)[0]
        : undefined;
    const rotation = await d.store.activeRotation().catch(() => null);
    const rotatingOut = rotation?.identifier === trend.identifier;
    return c.json({
      trend: {
        ...trendJson(trend, meta.get(id) ?? meta.get(base), latest.get(base)),
        rotatingOut,
        retiresAt: rotatingOut ? (await rotationRetiresAt(rotation))(trend) : null,
        // Why a source has no reading (LunarCrush files the name under another topic, say), so the page does not say "not yet".
        unmeasured: d.collector.unmeasured(base),
      },
      index,
      history,
      relistedAs: relisted?.identifier ?? null,
    });
  });

  // The trend's matching market on Phoenix (perpetuals on Solana mainnet, read only): its price,
  // funding and open interest, and hourly prices over the last week, to set beside the attention index.
  // An admin's link wins; crypto, equity, commodity and currency trends match by ticker without one.
  const marketSymbol = async (base: string): Promise<{ symbol: string | null; linkedBy: "admin" | "ticker" | null }> => {
    if (!d.phoenix) return { symbol: null, linkedBy: null };
    const chosen = await d.store.trendMarket(base);
    if (chosen !== undefined) return { symbol: chosen, linkedBy: chosen ? "admin" : null };
    const auto = autoSymbol(base, await d.phoenix.markets());
    return { symbol: auto, linkedBy: auto ? "ticker" : null };
  };
  app.get("/v1/trends/:identifier/market", async (c) => {
    const id = c.req.param("identifier").toLowerCase();
    if (!isNormalized(id)) return c.json({ error: "bad identifier" }, 400);
    const { symbol, linkedBy } = await marketSymbol(baseOf(id));
    if (!symbol || !d.phoenix) return c.json({ market: null });
    const [quote, candles] = await Promise.all([d.phoenix.quote(symbol), d.phoenix.candles(symbol, Math.floor(now() / 1000) - 7 * 86_400)]);
    if (!quote) return c.json({ market: null });
    c.header("cache-control", "public, max-age=30");
    return c.json({ market: { venue: "phoenix", site: PHOENIX_SITE, linkedBy, ...quote, candles } });
  });

  // History from Tredio's indexer: track records, trade history, the trader leaderboard and trend stats.
  const isAccount = isSolanaAddress;
  const fromIndexer = async (c: Context, read: (ix: IndexerReader) => Promise<unknown>) => {
    if (!d.indexer) return c.json({ error: "trade history is not available" }, 503);
    return c.json(await read(d.indexer));
  };
  app.get("/v1/accounts/:address", async (c) => {
    const address = c.req.param("address");
    if (!isAccount(address)) return c.json({ error: "bad account" }, 400);
    if (!d.indexer) return c.json({ error: "trade history is not available" }, 503);
    const account = await d.indexer.account(address);
    // ?optional=1: an account with no activity yet is an answer, not an error (the app asks this way).
    if (!account) return c.req.query("optional") === "1" ? c.json({ account: null }) : c.json({ error: "no activity yet" }, 404);
    return c.json({ account });
  });
  // The account as it stands on chain: who owns it, its label (0 a person, 1 the team's house
  // liquidity, 2 the team's bot), its USDC and its sessions. Null when it does not exist.
  app.get("/v1/accounts/:address/onchain", async (c) => {
    const address = c.req.param("address");
    if (!isAccount(address)) return c.json({ error: "bad account" }, 400);
    const a = await d.chain.account(address).catch(() => undefined);
    if (a === undefined) return c.json({ error: "could not read the account on chain; try again" }, 503);
    if (!a) return c.json({ account: null });
    const nowSec = Math.floor(now() / 1000);
    return c.json({
      account: {
        address,
        kind: a.kind === 0 ? "wallet" : "passkey",
        wallet: a.kind === 0 ? a.wallet : null,
        passkey: a.passkey,
        label: a.label,
        usdc: a.usdc.toString(),
        createdAt: a.createdAt,
        sessions: a.sessions.map((s) => ({ key: s.key, expires: s.expires, active: s.expires > nowSec, allowed: s.allowed, dailyCap: s.dailyCap.toString(), autopilot: s.key === executorKey })),
      },
    });
  });
  app.get("/v1/accounts/:address/activity", async (c) => {
    const address = c.req.param("address");
    if (!isAccount(address)) return c.json({ error: "bad account" }, 400);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    return fromIndexer(c, async (ix) => ({ items: (await ix.activity(address, limit)).map((i) => ({ ...i, explorer: i.tx ? txUrl(d.cfg.cluster, i.tx) : null })) }));
  });
  // Series the account holds outcome tokens of, old ones included; the app reads live balances on chain.
  app.get("/v1/accounts/:address/outcomes", async (c) => {
    const address = c.req.param("address");
    if (!isAccount(address)) return c.json({ error: "bad account" }, 400);
    return fromIndexer(c, async (ix) => ({ holdings: await ix.outcomeHoldings(address) }));
  });
  // Resting book orders of the account (the book has no per-owner view, so the indexer keeps them).
  app.get("/v1/accounts/:address/orders", async (c) => {
    const address = c.req.param("address");
    if (!isAccount(address)) return c.json({ error: "bad account" }, 400);
    return fromIndexer(c, async (ix) => ({ orders: (await ix.openOrders(address)).map((o) => ({ ...o, explorer: txUrl(d.cfg.cluster, o.tx) })) }));
  });
  // The team's demo traders (label 2) with a record are listed beside people, each row with its label, so the app tags them; the house never ranks.
  app.get("/v1/leaderboard/traders", (c) => fromIndexer(c, async (ix) => ({ traders: await ix.traders(50, (a) => d.store.signupNetworks(a), { demo: true }), ranked: RANKED })));
  // Standing: what the account has done, the sponsor's allowance it earns (the SDK's standing.ts),
  // its trend links a day, and what it still needs for the trader ranking.
  app.get("/v1/accounts/:address/standing", async (c) => {
    const address = c.req.param("address");
    if (!isAccount(address)) return c.json({ error: "bad account" }, 400);
    return fromIndexer(c, async (ix) => standingView(address, await ix.standing(address)));
  });
  // For the sponsor: the account a signing key acts for (its wallet's, or the one holding it as a
  // live session) and that account's allowance; a key the indexer has not seen gets a new
  // account's. Public like the chain it is read from.
  app.get("/v1/sponsor/allowance/:signer", async (c) => {
    const signer = c.req.param("signer");
    if (!isAccount(signer)) return c.json({ error: "bad key" }, 400);
    return fromIndexer(c, async (ix) => {
      const account = await ix.accountOfSigner(signer);
      return { signer, ...standingView(account, account ? await ix.standing(account) : NO_STANDING) };
    });
  });
  // An account's standing by its address: the sponsor reads who may act for an account on chain, then asks this for its allowance.
  app.get("/v1/sponsor/standing/:account", async (c) => {
    const account = c.req.param("account");
    if (!isAccount(account)) return c.json({ error: "bad account" }, 400);
    return fromIndexer(c, async (ix) => standingView(account, await ix.standing(account)));
  });
  // For the sponsor: the withdrawal token accounts it opened on its rent, each once for each trading account (sponsored-token-accounts.ts).
  // Only the deployment's sponsor key may claim; not a signed-in route.
  app.route(
    "/",
    sponsoredTokenAccountRoutes({ ledger: new SponsoredTokenAccounts(d.store.sql), sponsor: d.cfg.deployment.roles.sponsor, cluster: d.cfg.cluster, used, limit: rateLimit(600, 60_000, (c) => `sponsor-claims:${ipLimit(c)}`, now), now }),
  );
  app.get("/v1/trends/:identifier/stats", async (c) => {
    if (!d.indexer) return c.json({ error: "trade history is not available" }, 503);
    // A new listing has no trades yet: an empty answer, not an error (the app hides the strip). Every answer
    // carries the team's demo traders' figures apart (`demo`); `?demo=1` also answers for a trend only they traded.
    const stats = await d.indexer.trend(c.req.param("identifier"), Math.floor(now() / 1000), { withDemo: c.req.query("demo") === "1" });
    return c.json({ stats: stats ?? null });
  });

  // The queue with community picks: rank once to see who is ready, pick the most-awaited of those
  // (kept topics already go first), then rank again with the picks ahead of the rest.
  const rankWithPicks = (rows: Candidate[], latest: ReadonlyMap<string, Partial<Record<SourceName, Reading>>>, opts: QueueOptions, watchers: ReadonlyMap<number, number>) => {
    const ready = rankQueue(rows, latest, opts);
    const picks = communityPicks(
      ready.filter((r) => !opts.pinned?.has(r.identifier)),
      watchers,
      { minWatchers: d.cfg.PICK_MIN_WATCHERS, max: d.cfg.PICK_MAX },
    );
    return { queue: picks.size > 0 ? rankQueue(rows, latest, { ...opts, picks }) : ready, picks };
  };

  // "On the radar": approved candidates waiting for a live slot, with the attention measured so far,
  // a sparkline, the workflow's queue order and how many accounts wait on each. Cached briefly.
  let radarCache: { at: number; body: unknown } | null = null;
  app.get("/v1/candidates", async (c) => {
    if (!radarCache || now() - radarCache.at > 30_000) {
      const nowSec = Math.floor(now() / 1000);
      const rows = await d.store.candidates("approved", 200);
      const ids = rows.map((r) => r.identifier);
      const [latest, bound, history, watchers, trends] = await Promise.all([
        d.store.latest(ids),
        d.collector.latestBound(ids),
        d.store.historyMany(ids, SPARK_SOURCES, nowSec - SPARK_HOURS * 3600),
        d.store.watchCounts(rows.map((r) => r.id)),
        d.chain.trends().catch(() => []),
      ]);
      const tradable = new Set<string>();
      // The queue ranks by the readings the signers would take; the radar shows every reading.
      const { queue, picks } = rankWithPicks(rows, bound, { nowSec, confirmNetflowUsd: d.cfg.CRYPTO_CONFIRM_NETFLOW_USD, tradable, pinned: await d.store.pins() }, watchers);
      const position = new Map(queue.map((q, i) => [q.id, i + 1]));
      // A trend rotating out still holds its slot until it retires; its successor already has one.
      const outgoing = (await d.store.activeRotation())?.identifier;
      const live = trends.filter((t) => (t.status === "Active" || t.status === "Cooling") && t.identifier !== outgoing).length;
      radarCache = {
        at: now(),
        body: {
          slots: { live, max: d.cfg.MAX_LIVE_TRENDS },
          candidates: rows.map((r) => ({
            ...candidateJson(r, false),
            queue: position.get(r.id) ?? null,
            signal: signalOf(r),
            readings: readingsOf(latest.get(r.identifier), nowSec),
            ...sparkOf(history.get(r.identifier) ?? [], nowSec),
            watchers: watchers.get(r.id) ?? 0,
            pick: picks.has(r.identifier),
          })),
        },
      };
    }
    return c.json(radarCache.body);
  });
  app.get("/v1/candidates/watching", signedIn("read"), async (c) => c.json({ ids: [...(await d.store.watching(c.get("user")))] }));
  app.post("/v1/candidates/:id/watch", rateLimit(120, 3_600_000, ipLimit, now), signedIn("account"), async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "bad id" }, 400);
    // Watching is also a vote for community picks, so one account waits on a limited number at once.
    const already = await d.store.watching(c.get("user"));
    if (!already.has(id) && already.size >= MAX_WATCHES) return c.json({ error: `you can wait on up to ${MAX_WATCHES} topics at once` }, 409);
    if (!(await d.store.watch(id, c.get("user")))) return c.json({ error: "only candidates waiting to list can be watched" }, 404);
    radarCache = null;
    return c.json({ watching: true });
  });
  app.delete("/v1/candidates/:id/watch", signedIn("account"), async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "bad id" }, 400);
    await d.store.unwatch(id, c.get("user"));
    radarCache = null;
    return c.json({ watching: false });
  });
  // The trend being rotated out (its index goes stale on purpose): the keeper reads it so it does
  // not raise a stale-index alert, and the app shows a notice on its page.
  app.get("/v1/rotation", async (c) => {
    const r = await d.store.activeRotation();
    return c.json({ rotating: r ? [r.identifier] : [], since: r ? Math.floor(r.startedAt.getTime() / 1000) : null, replacement: r?.replacement ?? null });
  });

  // Link paste: a signed-in account proposes a trend and is its surfacer (the first surfacer of a
  // listed trend earns curation fees). Links always wait for a reviewer.
  app.post("/v1/links", rateLimit(6, 3_600_000, ipLimit, now), signedIn("account"), async (c) => {
    const parsed = linkBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "bad request" }, 400);
    const surfacer = c.get("user");
    if (parsed.data.surfacer && parsed.data.surfacer !== surfacer) return c.json({ error: "links are credited to the signed-in account" }, 403);
    // Each link makes its account a trend's surfacer, so new accounts propose a few a day and more
    // as they trade on more days (the SDK's linksPerDay); without the indexer, the flat ceiling.
    const perDay = d.indexer ? linksPerDay(await d.indexer.standing(surfacer)) : LINKS_PER_ACCOUNT_PER_DAY;
    if ((await d.store.recentLinkRequests(surfacer, 86_400)) >= perDay) {
      return c.json({ error: perDay < LINKS_PER_ACCOUNT_PER_DAY ? `${perDay} links a day for this account for now; every day you trade adds two more` : "daily link limit reached for this account" }, 429);
    }
    if (d.rings.ai && (await d.rings.ai.leftToday()) <= Math.ceil(d.cfg.AI_DAILY_CALLS * (1 - LINK_AI_SHARE))) {
      return c.json({ error: "link proposals are paused for today; try again tomorrow" }, 429);
    }
    const requestId = await d.store.addLinkRequest(parsed.data.url, surfacer);
    try {
      const info = await resolveLink(parsed.data.url, d.fetchImpl);
      const linkSignal = { kind: "link" as const, url: info.url, platform: info.platform, title: info.title, author: info.author, text: info.text };
      // Without an AI provider the link still becomes a proposal, for a reviewer to judge.
      const known = await d.store.knownIdentifiers();
      const { results, review } = d.ai.enabled ? await assess(d.ai, [linkSignal], known) : { results: [assessWithoutAi(linkSignal, new Set(known))], review: undefined };
      const a = results[0];
      if (!a) {
        await d.store.finishLinkRequest(requestId, "failed", null, "could not identify a topic");
        return c.json({ requestId, status: "failed", reason: "We could not tell what that link is about." }, 422);
      }
      // The AI review's bodies go with the proposal, as the radar's do.
      const stored = review ? await d.store.saveReview(review) : null;
      const p = await d.radar.propose(a, "link", { url: info.url, platform: info.platform, title: info.title }, surfacer, stored);
      await d.store.finishLinkRequest(requestId, p.status === "rejected" ? "rejected" : "proposed", p.id, p.reason);
      return c.json({ requestId, status: p.status, identifier: p.identifier, displayName: a.displayName, summary: a.summary, reason: p.reason, firstSurfacer: p.created });
    } catch (e) {
      const reason = e instanceof LinkError ? e.message : "the link could not be processed";
      await d.store.finishLinkRequest(requestId, "failed", null, reason);
      if (!(e instanceof LinkError)) d.log.warn({ err: e instanceof Error ? e.message : String(e) }, "link request failed");
      return c.json({ requestId, status: "failed", reason }, e instanceof LinkError ? 422 : 502);
    }
  });

  // The oracle's reads.
  const oracle = new Hono();
  oracle.use("*", bearer(d.cfg.ORACLE_TOKEN));
  // The queue in priority order (see queue.ts): only candidates with a reading the workflow still
  // accepts, and crypto only once smart money confirms it, so the workflow's turns go to
  // candidates that can become trends.
  oracle.get("/candidates", async (c) => {
    const approved = await d.store.candidates("approved", 200);
    // Only readings the signers would take decide who is ready (Collector.latestBound).
    const latest = await d.collector.latestBound(approved.map((a) => a.identifier));
    const tradable = new Set<string>();
    const [pins, watchers] = await Promise.all([d.store.pins(), d.store.watchCounts(approved.map((a) => a.id))]);
    const { queue: ranked, picks } = rankWithPicks(approved, latest, { nowSec: Math.floor(now() / 1000), confirmNetflowUsd: d.cfg.CRYPTO_CONFIRM_NETFLOW_USD, tradable, pinned: pins }, watchers);
    const rotation = await d.store.activeRotation();
    return c.json({
      // `pinned`: kept by an admin; the workflow tries it first and lists crypto without smart-money inflow.
      // `pick`: a community pick; the workflow tries it right after kept topics, with every listing check.
      // `reviewRequestHash` and `reviewResponseHash`: SHA-256 of the AI review's bodies, which the listing records (GET /v1/reviews/<hash>).
      candidates: replacementFirst(ranked, rotation?.replacement).map((a) => ({
        identifier: a.identifier,
        keywords: a.keywords.slice(0, 5),
        surfacer: a.surfacer,
        ticker: a.ticker,
        reviewRequestHash: a.reviewRequestHash,
        reviewResponseHash: a.reviewResponseHash,
        pinned: pins.has(a.identifier),
        pick: !pins.has(a.identifier) && picks.has(a.identifier),
      })),
      // The workflow stops updating these (see rotation.ts) and counts their slots as free.
      rotating: rotation ? [rotation.identifier] : [],
    });
  });
  oracle.get("/measurements", async (c) => {
    const tracked = await d.collector.tracked();
    const asked = (c.req.query("ids") ?? "").split(",").map((s) => baseOf(s.trim().toLowerCase())).filter(Boolean);
    const wanted = asked.length > 0 ? new Set(asked) : null;
    const rows = tracked.filter((t) => !wanted || wanted.has(t.identifier));
    const latest = await d.collector.latestBound(rows.map((t) => t.identifier), tracked);
    return c.json({
      observedAt: Math.floor(now() / 1000),
      trends: Object.fromEntries(
        rows.map((t) => [t.identifier, { keywords: t.keywords, article: t.article, ticker: t.ticker, readings: oracleReadings(latest.get(t.identifier)) }]),
      ),
    });
  });
  app.route("/v1/oracle", oracle);

  // Sign-ins, before the routes that check them: the app's account sessions, the vault identity,
  // and every admin request signed by a wallet (bearer tokens skip it; they cost no chain read).
  const signInLimit = rateLimit(SIGN_INS_PER_WINDOW, SIGN_IN_WINDOW_MS, (c) => `sign-in:${ipLimit(c)}`, now);
  app.use("/v1/auth/session", signInLimit);
  app.use("/v1/identity/session", signInLimit);
  // App sign-in: the account's wallet, or one of its active session keys, signs `signInMessage`. The
  // token records which, and the scopes it holds follow from that (user-auth.ts).
  app.post("/v1/auth/session", async (c) => {
    const body = signInBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") }, 400);
    try {
      const t = await keys.verify(body.data, Math.floor(now() / 1000));
      const scopes = apiScopes(t.kind === "wallet" ? { kind: "wallet" } : { kind: "session", allowed: t.allowed });
      return c.json({ token: issueUserToken(d.adminSessionSecret, t), account: t.account, signer: t.signer, kind: t.kind, allowed: t.allowed, scopes, expiresAt: t.expiresAt });
    } catch (e) {
      if (e instanceof SignInError) return c.json({ error: e.message }, 401);
      if (e instanceof ChainUnavailableError) return c.json({ error: "could not check the account on chain; try again" }, 503);
      throw e;
    }
  });
  app.post("/v1/auth/session/revoke", signedIn("any"), async (c) => {
    const token = c.get("token");
    await d.store.revoke(tokenHash(token), tokenExpiry(token));
    return c.json({ ok: true });
  });
  const adminSignedLimit = rateLimit<{ Variables: { admin: string; token: string | null } }>(SIGN_INS_PER_WINDOW, SIGN_IN_WINDOW_MS, (c) => `admin-signed:${ipLimit(c)}`, now);

  // Admin, signed by an allowlisted wallet.
  const admin = new Hono<{ Variables: { admin: string; token: string | null } }>();
  admin.use("*", (c, next) => (/^Bearer\s/i.test(c.req.header("authorization") ?? "") ? next() : adminSignedLimit(c, next)));
  admin.use("*", adminAuth(d.cfg.ADMIN_WALLETS, d.adminSessionSecret, (h) => d.store.isRevoked(h), used, now));
  // The oracle's newest reports and listings, each signature checked over the exact bytes.
  const oracleLog = d.oracleLog ?? new OracleLog(d.chain.rpc, d.chain.registry, () => d.chain.registryState());
  admin.get("/oracle", async (c) => {
    try {
      return c.json(await oracleLog.view());
    } catch (e) {
      d.log.warn({ err: (e as Error).message }, "oracle log read failed");
      return c.json({ error: "could not read the registry's transactions; try again" }, 503);
    }
  });
  admin.get("/health", async (c) => {
    const h = await healthDetail();
    return c.json(h, h.ok ? 200 : 503);
  });
  // Each service's own health in detail: the keys it sends from with their SOL, and its alerts.
  admin.get("/services", async (c) => c.json({ services: await serviceDetails(parseServices(d.cfg.STATUS_SERVICES)) }));
  // Everything at once for the system view: services, chain and indexer, oracle, LunarCrush's allowance,
  // proxy routes, sources, RPC providers, wallets and recent errors, with what is wrong ranked first. It spends no calls.
  admin.get("/system", async (c) => {
    if (!d.system) return c.json({ error: "the system view is not configured" }, 404);
    return c.json(await d.system.report());
  });
  // Signs the session token out everywhere, not just in the tab that holds it.
  admin.post("/session/revoke", async (c) => {
    const token = c.get("token");
    if (!token) return c.json({ error: "sign out applies to session tokens" }, 400);
    const expiry = tokenExpiry(token);
    await d.store.revoke(tokenHash(token), expiry);
    return c.json({ ok: true });
  });
  // Exchanges one signed request for a bearer token, so the admin UI asks the wallet once. Only a
  // freshly signed request mints one: a bearer token cannot renew itself past its expiry or sign-out.
  admin.post("/session", (c) => {
    if (c.get("token") !== null) return c.json({ error: "sign this request with the admin wallet" }, 403);
    const expiresAt = Math.floor(now() / 1000) + ADMIN_SESSION_SEC;
    return c.json({ token: issueSession(d.adminSessionSecret, c.get("admin"), expiresAt), account: c.get("admin"), expiresAt });
  });
  admin.get("/candidates", async (c) => {
    const status = c.req.query("status");
    const valid: CandidateStatus[] = ["pending", "approved", "rejected", "live", "retired"];
    const rows = await d.store.candidates(valid.includes(status as CandidateStatus) ? (status as CandidateStatus) : null, 300);
    return c.json({ candidates: rows.map((r) => candidateJson(r, true)) });
  });
  // A topic an admin adds by hand ("manual"): approved at once, credited to nobody (no curation
  // fees), with no AI review (no review hashes on chain). It waits in the queue
  // like any approved candidate until the oracle lists it.
  admin.post("/candidates", async (c) => {
    const b = z
      .object({
        identifier: z.string().refine(isNormalized, "identifiers use a-z, 0-9 and :._- only").refine((i) => i.includes(":"), "prefix the identifier with its class, for example topic:"),
        displayName: z.string().trim().min(1).max(40),
        keywords: z.array(z.string().trim().min(1).max(60)).min(1).max(5),
        article: z.string().trim().max(200).nullable().default(null),
        summary: z.string().trim().max(140).nullable().default(null),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: b.error.issues[0]?.message ?? "bad request" }, 400);
    const identifier = baseOf(b.data.identifier);
    const assetClass = assetClassOf(identifier);
    const { candidate, created } = await d.store.insertCandidate({
      identifier,
      displayName: b.data.displayName,
      assetClass,
      keywords: b.data.keywords,
      article: b.data.article,
      ticker: tickerOf(identifier),
      summary: b.data.summary,
      source: "manual",
      sourceRef: { addedBy: c.get("admin") },
      surfacer: null,
      status: "approved",
      confidence: 1,
      ai: {},
      decidedBy: c.get("admin"),
      review: null,
    });
    if (!created) return c.json({ error: "a candidate with that identifier already exists", candidate: candidateJson(candidate, true) }, 409);
    radarCache = null;
    d.log.info({ identifier, by: c.get("admin") }, "candidate added by an admin");
    return c.json({ candidate: candidateJson(candidate, true) }, 201);
  });
  admin.post("/candidates/:id/decision", async (c) => {
    const id = Number(c.req.param("id"));
    const parsed = decisionBody.safeParse(await c.req.json().catch(() => null));
    if (!Number.isInteger(id) || !parsed.success) return c.json({ error: parsed.success ? "bad id" : (parsed.error.issues[0]?.message ?? "bad request") }, 400);
    const b = parsed.data;
    if (b.identifier && b.identifier !== baseOf(b.identifier)) return c.json({ error: "use the base identifier; versions are assigned on listing" }, 400);
    // Terms an admin changes on a reviewed candidate drop its review (src/admin-terms.ts).
    const current = Number.isInteger(id) ? await d.store.candidate(id) : null;
    const terms = current ? adminTermsEdit(current, { identifier: b.identifier, keywords: b.keywords, article: b.article }) : { drop: false, wrong: [] };
    if (b.decision === "approve" && terms.wrong.length) return c.json({ error: `without the AI review, each keyword and the article must spell the trend's name (or be its ticker's cashtag): ${terms.wrong.join(", ")}` }, 400);
    const row = await d.store
      .decide(
        id,
        b.decision === "approve" ? "approved" : "rejected",
        c.get("admin"),
        { identifier: b.identifier, displayName: b.displayName, keywords: b.keywords, article: b.article, summary: b.summary },
        // Only a listing binds the terms, so only an approval drops the review; a rejection keeps it.
        b.decision === "approve" && terms.drop,
      )
      .catch((e: Error) => {
        if (/unique/i.test(e.message)) return "duplicate" as const;
        throw e;
      });
    if (row === "duplicate") return c.json({ error: "another candidate already uses that identifier" }, 409);
    if (!row) return c.json({ error: "no such candidate, or it is already live" }, 404);
    d.log.info({ id, decision: b.decision, by: c.get("admin") }, "candidate decided");
    return c.json({ candidate: candidateJson(row, true) });
  });
  // Rotation: the rules, the running rotation, recent ones, and each live trend with its pin and
  // which of the rules it meets now (see rotation.ts).
  const rotationJson = (r: Rotation) => ({ ...r, startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null });
  admin.get("/rotation", async (c) => {
    const nowSec = Math.floor(now() / 1000);
    const [trends, meta, pins, active, recent] = await Promise.all([d.chain.trends(), d.store.trendMeta(), d.store.pins(), d.store.activeRotation(), d.store.rotations(10)]);
    const live = trends.filter((t) => t.status === "Active" || t.status === "Cooling");
    const sorted = live.map((t) => t.index).sort((a, b) => a - b);
    const m = Math.floor(sorted.length / 2);
    const median = sorted.length === 0 ? null : sorted.length % 2 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2;
    // The fourth rule: fewer mentions than the strongest candidate ready to list (as the collector ranks them).
    const approved = await d.store.candidates("approved", 500);
    const latest = await d.collector.latestBound([...approved.map((x) => x.identifier), ...live.map((t) => baseOf(t.identifier))]);
    const ready = rankQueue(approved, latest, { nowSec, confirmNetflowUsd: d.cfg.CRYPTO_CONFIRM_NETFLOW_USD, tradable: new Set<string>(), pinned: pins });
    const picks = communityPicks(
      ready.filter((r) => !pins.has(r.identifier)),
      await d.store.watchCounts(ready.map((r) => r.id)),
      { minWatchers: d.cfg.PICK_MIN_WATCHERS, max: d.cfg.PICK_MAX },
    );
    const strongest = ready.reduce<{ identifier: string; mentions: number } | null>((best, x) => {
      const n = mentionsOf(latest.get(x.identifier), nowSec);
      return !best || n > best.mentions ? { identifier: x.identifier, mentions: Math.round(n) } : best;
    }, null);
    const liveBases = new Set(live.map((t) => baseOf(t.identifier)));
    // Each live trend's Phoenix market (read-only price context on its page), as the admin can change it.
    const markets = new Map(await Promise.all([...liveBases].map(async (b) => [b, await marketSymbol(b).catch(() => ({ symbol: null, linkedBy: null }))] as const)));
    return c.json({
      strongest,
      // Kept topics not live now (retired, waiting to list again first in line).
      keptWaiting: [...pins].filter((b) => !liveBases.has(b)).sort(),
      // Community picks: tried right after kept topics (most awaited first).
      picks: [...picks].map(([identifier, watchers]) => ({ identifier, watchers })),
      pickRules: { minWatchers: d.cfg.PICK_MIN_WATCHERS, max: d.cfg.PICK_MAX },
      rules: { enabled: d.cfg.ROTATION === "on", maxLive: d.cfg.MAX_LIVE_TRENDS, minAgeSec: d.cfg.ROTATION_MIN_AGE_SEC, fadeRatio: d.cfg.ROTATION_FADE_RATIO, timeoutSec: d.cfg.ROTATION_TIMEOUT_SEC, listGraceSec: d.cfg.ROTATION_LIST_GRACE_SEC, cooldownSec: d.cfg.ROTATION_COOLDOWN_SEC },
      median,
      active: active ? rotationJson(active) : null,
      recent: recent.map(rotationJson),
      live: live
        .map((t) => ({
          identifier: t.identifier,
          base: baseOf(t.identifier),
          displayName: (meta.get(t.identifier) ?? meta.get(baseOf(t.identifier)))?.displayName ?? null,
          status: t.status.toLowerCase(),
          index: t.index,
          peakIndex: t.peakIndex,
          ageSec: nowSec - t.createdAt,
          pinned: pins.has(baseOf(t.identifier)),
          rotatingOut: active?.identifier === t.identifier,
          market: markets.get(baseOf(t.identifier)) ?? { symbol: null, linkedBy: null },
          mentions: Math.round(mentionsOf(latest.get(baseOf(t.identifier)), nowSec)),
          meets: {
            age: nowSec - t.createdAt >= d.cfg.ROTATION_MIN_AGE_SEC,
            faded: t.peakIndex > 0 && t.index <= d.cfg.ROTATION_FADE_RATIO * t.peakIndex,
            belowMedian: median !== null && t.index < median,
            weaker: strongest !== null && mentionsOf(latest.get(baseOf(t.identifier)), nowSec) < strongest.mentions,
          },
        }))
        .sort((a, b) => a.index - b.index),
    });
  });
  admin.post("/pins", async (c) => {
    const parsed = z.object({ identifier: z.string().min(3).max(64), pinned: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "bad request" }, 400);
    const base = baseOf(parsed.data.identifier.toLowerCase());
    // Only a live trend can be kept: a crypto topic lists on smart-money inflow first, and only a
    // pin made after that lets it list again without it. Unpinning always works.
    if (parsed.data.pinned) {
      const live = (await d.chain.trends()).some((t) => (t.status === "Active" || t.status === "Cooling") && baseOf(t.identifier) === base);
      if (!live) return c.json({ error: "only a live trend can be kept" }, 409);
    }
    await d.store.setPin(base, parsed.data.pinned, c.get("admin"));
    // Keeping a trend that is rotating out calls its rotation off; the workflow resumes its updates.
    const active = await d.store.activeRotation();
    if (parsed.data.pinned && active?.base === base) await d.store.finishRotation(active.id, "cancelled", "kept by an admin");
    d.log.info({ identifier: base, pinned: parsed.data.pinned, by: c.get("admin") }, "trend pin changed");
    return c.json({ identifier: base, pinned: parsed.data.pinned });
  });
  // A trend's Phoenix market: the current link, the ticker match, markets its words name, and every market.
  admin.get("/markets", async (c) => {
    if (!d.phoenix) return c.json({ error: "Phoenix is not configured" }, 404);
    const id = (c.req.query("identifier") ?? "").toLowerCase();
    if (!isNormalized(id)) return c.json({ error: "bad identifier" }, 400);
    const base = baseOf(id);
    const [markets, chosen, meta] = await Promise.all([d.phoenix.markets(), d.store.trendMarket(base), d.store.trendMeta()]);
    if (markets.size === 0) return c.json({ error: "Phoenix did not answer; try again" }, 503);
    const m = meta.get(id) ?? meta.get(base);
    const auto = autoSymbol(base, markets);
    return c.json({
      identifier: base,
      symbol: chosen === undefined ? auto : chosen,
      linkedBy: chosen === undefined ? (auto ? "ticker" : null) : "admin",
      auto,
      suggestions: suggestSymbols([m?.displayName ?? "", ...(m?.keywords ?? []), m?.summary ?? ""], markets),
      markets: [...markets.values()].sort((a, b) => a.symbol.localeCompare(b.symbol)).map((x) => ({ symbol: x.symbol, name: x.name, assetClass: x.assetClass })),
    });
  });
  // Links a trend to a Phoenix market (a symbol), to none (null), or back to the ticker match ("auto").
  admin.post("/trends/market", async (c) => {
    const parsed = z.object({ identifier: z.string().min(3).max(64), symbol: z.union([z.string().min(1).max(24), z.null()]) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "bad request" }, 400);
    if (!d.phoenix) return c.json({ error: "Phoenix is not configured" }, 404);
    const id = parsed.data.identifier.toLowerCase();
    if (!isNormalized(id)) return c.json({ error: "bad identifier" }, 400);
    const base = baseOf(id);
    const { symbol } = parsed.data;
    if (symbol !== null && symbol !== "auto") {
      const markets = await d.phoenix.markets();
      if (markets.size === 0) return c.json({ error: "Phoenix did not answer; try again" }, 503);
      if (!markets.has(symbol)) return c.json({ error: `Phoenix lists no active market ${symbol}` }, 400);
    }
    await d.store.setTrendMarket(base, symbol === "auto" ? undefined : symbol, c.get("admin"));
    d.log.info({ identifier: base, symbol, by: c.get("admin") }, "trend market changed");
    return c.json({ identifier: base, ...(await marketSymbol(base)) });
  });
  // Retires a live trend now: a rotation with no replacement, so the oracle stops updating it and
  // the registry retires it as stale; its open rounds settle at its last index. Pinning it again
  // (or cancelling the rotation) brings it back before then.
  admin.post("/trends/retire", async (c) => {
    const parsed = z.object({ identifier: z.string().min(3).max(64) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "bad request" }, 400);
    const trend = (await d.chain.trends()).find((t) => t.identifier === parsed.data.identifier && (t.status === "Active" || t.status === "Cooling"));
    if (!trend) return c.json({ error: "only a live trend can be retired" }, 409);
    const base = baseOf(trend.identifier);
    if ((await d.store.pins()).has(base)) await d.store.setPin(base, false, c.get("admin"));
    const started = await d.store.startRotation({ identifier: trend.identifier, base, trendId: trend.id, replacement: null, reason: `retired by an admin (${c.get("admin")})` });
    if (!started) return c.json({ error: "a rotation is already running; let it finish or call it off first" }, 409);
    d.log.info({ identifier: trend.identifier, by: c.get("admin") }, "trend retired by an admin");
    return c.json({ rotation: started }, 202);
  });
  admin.post("/rotation/cancel", async (c) => {
    const active = await d.store.activeRotation();
    if (!active) return c.json({ error: "no rotation is running" }, 404);
    await d.store.finishRotation(active.id, "cancelled", "called off by an admin");
    d.log.info({ identifier: active.identifier, by: c.get("admin") }, "rotation called off");
    return c.json({ cancelled: active.identifier });
  });
  // Runs take a minute or more, so they start in the background; /health shows the outcome.
  admin.post("/jobs/:name/run", (c) => {
    const name = c.req.param("name");
    if (name !== "radar" && name !== "collector" && name !== "history") return c.json({ error: "no such job" }, 404);
    return c.json({ started: d.jobs.trigger(name) }, 202);
  });
  const signalsSecret = d.cfg.SIGNALS_SECRET ? new Uint8Array(Buffer.from(d.cfg.SIGNALS_SECRET, "hex")) : null;
  const autopilotDeps = {
    isRevoked: (h: string) => d.store.isRevoked(h),
    store: d.autopilot.store,
    service: d.autopilot.service,
    account: readAccount,
    executorKey,
    signalAccess: (follower: string, leader: string) => signalAccessActive(d.store.sql, follower, leader, Math.floor(now() / 1000)),
    keys,
    approvals,
    sessionSecret: d.adminSessionSecret,
    botAccount: d.cfg.AUTOPILOT_BOT_TRADING_ACCOUNT,
    signupNetworks: (a: string[]) => d.store.signupNetworks(a),
    indexer: d.indexer ?? null,
    log: d.log,
    now,
  };
  admin.route("/", autopilotAdminRoutes(autopilotDeps));
  admin.route("/", moderationRoutes({ sql: d.store.sql, open: signalsSecret ? (x) => openStoredSignal(signalsSecret, x) : undefined }));
  admin.route("/", waitlistAdminRoutes({ sql: d.store.sql }));
  app.route("/v1/admin", admin);
  app.route("/v1", autopilotRoutes(autopilotDeps));
  // How USDC reaches an account (the faucet's test USDC on devnet).
  app.route("/v1", depositRoutes({ deployment: d.cfg.deployment }));
  app.route("/v1", socialRoutes({ sql: d.store.sql, chain: d.chain, approvals, sessionSecret: d.adminSessionSecret, isRevoked: (h) => d.store.isRevoked(h), used, activeDays: d.indexer ? (a) => d.indexer!.activeDays(a) : undefined, labels: d.indexer ? (a) => d.indexer!.labels(a) : undefined, now }));
  // A signal's price is its attention perp's mark: the index of its topic's live listing (signals name the
  // topic, so a trend that listed again as `<base>.2` keeps its signals).
  const signalMark = async (market: string) => liveListingOf(await d.chain.trends().catch(() => []), market)?.index ?? null;
  app.route(
    "/v1",
    signalsRoutes({ sql: d.store.sql, secret: signalsSecret, memo: d.memo ?? null, readTx: (sig) => readTransaction(d.chain.rpc, sig), signedIn, used, mark: signalMark, labels: d.indexer ? (a) => d.indexer!.labels(a) : undefined, now }),
  );
  app.route("/v1", ownerApprovalRoutes(approvals, signedIn, now));
  // Sign-up: the sponsor pays for a new account only with this API's ticket.
  app.route("/v1", activationTicketRoutes(d.tickets ?? null, d.cfg.TRUSTED_PROXY_HOPS, now, d.cfg.ACTIVATION_TICKET_REQUESTS_PER_HOUR));
  // The Mainnet waitlist, from the app and the website. Client addresses are stored as keyed hashes.
  app.route("/v1", waitlistRoutes({ sql: d.store.sql, trustedProxyHops: d.cfg.TRUSTED_PROXY_HOPS, ipSecret: d.adminSessionSecret, now }));
  // The read-only RPC relay for the public checks (pnpm judge and friends): reads only, through this API's own keys.
  const pool = d.chain.keyed ? d.chain.pool : null;
  const relay = { forward: pool ? pool.forward : null, programs: Object.values(d.cfg.deployment.programs), unitsPerDay: d.cfg.RPC_RELAY_UNITS_PER_DAY };
  app.route("/v1", rpcRelayRoutes({ ...relay, trustedProxyHops: d.cfg.TRUSTED_PROXY_HOPS, log: d.log, now }));
  // Pay-per-call x402 routes for agents (USDC on Solana, no sign-in): full index history, backtests.
  app.route(
    "/v1",
    x402Routes({
      cfg: d.cfg,
      sql: d.store.sql,
      trends: () => d.chain.trends(),
      history: d.history,
      backtest: (rule, days, nowSec) => d.autopilot.service.backtest(rule, days, nowSec),
      log: d.log,
      now,
      ...(d.facilitator !== undefined ? { facilitator: d.facilitator } : {}),
    }),
  );

  // Web Push subscriptions for the signed-in account's devices.
  const subscription = z.object({
    endpoint: z.string().max(1000).refine(isPushEndpoint, "push endpoints must be a browser push service (https)"),
    keys: z.object({ p256dh: z.string().min(40).max(200), auth: z.string().min(10).max(100) }),
    topics: z.array(z.enum(TOPICS as [Topic, ...Topic[]])).min(1).default([...TOPICS]),
  });
  app.get("/v1/push/vapid", (c) => (d.push.vapid ? c.json({ publicKey: d.push.vapid.publicKey }) : c.json({ error: "push is not configured" }, 503)));
  // Attention alerts (alerts.ts): set on a live topic, kept per account, checked every minute and
  // pushed under the "alerts" topic.
  type Vars = UserVars;
  const alertTarget = z.object({ trend: z.string().min(3).max(64) });
  const alertBody = z.union([
    alertTarget.extend({ kind: z.enum(["rise", "drop"]), changePct: z.number().min(5).max(500), windowMin: z.number().int().min(15).max(1440) }),
    alertTarget.extend({ kind: z.enum(["above", "below"]), level: z.number().gt(0).lt(100) }),
  ]);
  const liveListing = async (base: string) =>
    (await d.chain.trends())
      .filter((t) => (t.status === "Active" || t.status === "Cooling") && baseOf(t.identifier) === base)
      .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
  const alertJson = (a: Alert, live: Map<string, string>, names: Map<string, TrendMeta>) => {
    const identifier = live.get(a.base) ?? null;
    return {
      id: a.id,
      trend: a.base,
      identifier,
      name: (identifier ? names.get(identifier)?.displayName : undefined) ?? names.get(a.base)?.displayName ?? a.base,
      kind: a.kind,
      changePct: a.changePct,
      windowMin: a.windowMin,
      level: a.level,
      createdAt: a.createdAt.toISOString(),
      lastFiredAt: a.lastFiredAt?.toISOString() ?? null,
      firedCount: a.firedCount,
    };
  };
  const liveByBase = async () => {
    const out = new Map<string, string>();
    for (const t of (await d.chain.trends()).filter((x) => x.status === "Active" || x.status === "Cooling").sort((a, b) => a.createdAt - b.createdAt)) out.set(baseOf(t.identifier), t.identifier);
    return out;
  };
  app.get("/v1/alerts", signedIn("read"), async (c) => {
    if (!d.alerts) return c.json({ error: "alerts are not available" }, 503);
    const [list, live, names] = await Promise.all([d.alerts.list(c.get("user")), liveByBase(), d.store.trendMeta()]);
    return c.json({ alerts: list.map((a) => alertJson(a, live, names)), max: MAX_ALERTS });
  });
  app.post("/v1/alerts", signedIn("account"), rateLimit<Vars>(60, 3_600_000, (c) => `alerts:${c.get("user")}`, now), async (c) => {
    if (!d.alerts) return c.json({ error: "alerts are not available" }, 503);
    const b = alertBody.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: b.error.issues[0]?.message ?? "bad alert" }, 400);
    const base = baseOf(b.data.trend.toLowerCase());
    const trend = await liveListing(base);
    if (!trend) return c.json({ error: "alerts can be set only on a live trend" }, 404);
    if ((await d.alerts.count(c.get("user"))) >= MAX_ALERTS) return c.json({ error: `you can keep up to ${MAX_ALERTS} alerts; remove one first` }, 409);
    const crossing = b.data.kind === "above" || b.data.kind === "below";
    const level = "level" in b.data ? b.data.level : null;
    // A crossing set past its level waits for the next crossing instead of firing at once.
    const past = level !== null && (b.data.kind === "above" ? trend.index >= level : trend.index <= level);
    const alert = await d.alerts.create(c.get("user"), {
      base,
      kind: b.data.kind,
      changePct: "changePct" in b.data ? b.data.changePct : null,
      windowMin: "windowMin" in b.data ? b.data.windowMin : null,
      level,
      armed: !(crossing && past),
    });
    const [live, names] = await Promise.all([liveByBase(), d.store.trendMeta()]);
    return c.json({ alert: alertJson(alert, live, names), alreadyPast: crossing && past }, 201);
  });
  app.delete("/v1/alerts/:id", signedIn("account"), async (c) => {
    if (!d.alerts) return c.json({ error: "alerts are not available" }, 503);
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "bad id" }, 400);
    if (!(await d.alerts.remove(c.get("user"), id))) return c.json({ error: "no such alert" }, 404);
    return c.json({ removed: id });
  });

  app.post("/v1/push/subscriptions", signedIn("account"), async (c) => {
    const b = subscription.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: b.error.issues[0]?.message ?? "bad subscription" }, 400);
    const stored = await d.push.subscribe(c.get("user"), { endpoint: b.data.endpoint, p256dh: b.data.keys.p256dh, auth: b.data.keys.auth, topics: b.data.topics });
    if (!stored) return c.json({ error: "another account receives notifications on this browser; it must turn them off first" }, 409);
    return c.json({ ok: true }, 201);
  });
  app.delete("/v1/push/subscriptions", signedIn("account"), async (c) => {
    const b = z.object({ endpoint: z.string() }).safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: "endpoint required" }, 400);
    await d.push.unsubscribe(c.get("user"), b.data.endpoint);
    return c.json({ ok: true });
  });

  // Devnet USDC comes from the faucet program: a wallet draws up to the daily limit each UTC day.
  // This says the limit, the mint and, for `?wallet=`, what the wallet drew today.
  app.get("/v1/faucet", async (c) => {
    if (d.cfg.cluster !== "devnet") return c.json({ available: false });
    const wallet = c.req.query("wallet");
    const dailyLimit = String(d.cfg.deployment.params.faucetDailyLimit ?? 0);
    const base = { available: true, program: d.cfg.deployment.programs.faucet, mint: d.cfg.deployment.accounts.usdcMint, dailyLimit };
    if (!wallet) return c.json(base);
    if (!isSolanaAddress(wallet)) return c.json({ error: "wallet: an address" }, 400);
    const claim = await faucetProgram.fetchMaybeClaim(d.chain.rpc, await pdas.faucetClaim(wallet as Address), { commitment: "confirmed" }).catch(() => null);
    const today = Math.floor(now() / 86_400_000);
    const drawn = claim?.exists && Number(claim.data.day) === today ? claim.data.drawn : 0n;
    return c.json({ ...base, wallet, drawnToday: drawn.toString(), leftToday: (BigInt(dailyLimit) > drawn ? BigInt(dailyLimit) - drawn : 0n).toString() });
  });

  // An AI review's exact request and response bodies, by the hashes a listing records (ai/routes.ts).
  app.route("/v1", reviewRoutes(d.store));

  // Public status: every service, the oracle and the chain head, as up or down. Cached briefly. It answers
  // 503 when something is down, for uptime monitors; `?soft=1` answers 200 with the same body, so the
  // app, which shows what is down, logs no failed request in the browser.
  let statusCache: { at: number; body: Awaited<ReturnType<typeof status>>; accounts: { people: number; house: number; demo: number } | null } | null = null;
  // The enclave signer: Google's attestation, every claim the signer set relies on, and the raw token
  // so anyone can check it again. One check at a time, each outbound request within 8 s; a verified
  // view is kept five minutes, any other thirty seconds (enclave.ts).
  const enclave = new EnclaveCache(() => checkEnclave(d.cfg.deployment, async () => (await d.chain.registryState()).signers, d.fetchImpl ?? fetch, now()), now);
  app.get("/v1/enclave", async (c) => {
    const view = await enclave.get();
    const maxAge = enclave.maxAgeSec(view);
    c.header("cache-control", maxAge > 0 ? `public, max-age=${maxAge}` : "no-store");
    return c.json(view);
  });

  app.get("/v1/status", async (c) => {
    if (!statusCache || now() - statusCache.at > 10_000) {
      const rotating = await d.store.activeRotation().catch(() => null);
      statusCache = {
        at: now(),
        body: await status(
          d.chain,
          parseServices(d.cfg.STATUS_SERVICES),
          {
            oracleStaleSec: d.cfg.ORACLE_STALE_SEC,
            rotating: new Set(rotating ? [rotating.identifier] : []),
            held: async (ids, nowSec) => heldTrends(await d.store.latest(readingKeys(ids)), ids, nowSec),
            aiReviews: d.ai.enabled,
          },
          Math.floor(now() / 1000),
        ),
        // Who the trading accounts belong to, from the indexer (null without one): it never decides `ok`.
        accounts: d.indexer ? await d.indexer.accountsByLabel().catch(() => null) : null,
      };
    }
    const body = { ...statusCache.body, accounts: statusCache.accounts };
    return c.json(body, statusCache.body.ok || c.req.query("soft") === "1" ? 200 : 503);
  });

  return app;
}
