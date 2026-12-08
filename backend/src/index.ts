import { randomBytes } from "node:crypto";
import { METHOD } from "@tredio/sdk";
import { Ai, type Provider } from "./ai/providers";
import { anthropicProvider } from "./ai/anthropic";
import { chatProvider } from "./ai/openai";
import { createApp } from "./api/app";
import { KeyRing } from "./budget";
import { ChainReader } from "./chain";
import { Collector } from "./collector";
import { loadConfig } from "./config";
import { applySchema, connect } from "./db";
import { Phoenix } from "./markets/phoenix";
import { log } from "./log";
import { AutopilotService } from "./autopilot/service";
import { AutopilotStore } from "./autopilot/store";
import { IndexHistory } from "./history";
import { SignupPuzzle } from "./activation/puzzle";
import { ActivationTickets, ed25519Seed } from "./activation/tickets";
import { Jobs } from "./jobs";
import { Alerts } from "./alerts";
import { baseOf } from "./identifiers";
import { Dispatcher } from "./notify/dispatcher";
import { Push } from "./notify/push";
import { pauseLapsedSignalFollows } from "./signals/routes";
import { resolveCalls } from "./social/routes";
import { DEFAULT_RADAR, Radar } from "./radar";
import { Bluesky } from "./sources/bluesky";
import { CoinGecko } from "./sources/coingecko";
import { Lunarcrush } from "./sources/lunarcrush";
import { proxyHost } from "./sources/proxy-routes";
import { pgFallbackUsage, ProxyFallback } from "./sources/proxy-pool";
import { RouteHealth } from "./sources/route-health";
import { Gdelt } from "./sources/gdelt";
import { GeckoTerminal } from "./sources/geckoterminal";
import { HackerNews } from "./sources/hackernews";
import { Nansen } from "./sources/nansen";
import { hasContact, Wikipedia } from "./sources/wikipedia";
import { Store } from "./store";
import { IndexerReader } from "./indexer";
import { backendErrors } from "./errors";
import { SourceStats } from "./sources/stats";
import { heldTrends, readingKeys } from "./status";
import { secretsOf, SystemMonitor } from "./system";
import { MemoSender, signerFromSeed } from "./signals/chain";

const startedAt = Date.now();
const cfg = loadConfig(process.env);
const sql = connect(cfg.DATABASE_URL);
const applied = await applySchema(sql);
log.info({ schemaFiles: applied.length, cluster: cfg.cluster, heliusKeys: cfg.HELIUS_API_KEYS.length }, "database ready");

const store = new Store(sql);
const chain = new ChainReader(cfg.deployment, { heliusKeys: cfg.HELIUS_API_KEYS, extraUrls: cfg.SOLANA_RPC_URLS, log: (msg, fields) => log.warn(fields, msg) });
// Listings the registry no longer holds keep their last mirrored index.
chain.lastKnown = (ids) => history.lastKnown(ids);
// The first page view should not pay for the first registry read.
void chain.trends().catch((e: Error) => log.warn({ err: e.message }, "registry warm-up failed"));

// Every source's requests are counted for the admin system view (sources/stats.ts).
const sourceStats = new SourceStats(backendErrors);
// One record of which proxy routes answer, shared by the keyless fallback and GDELT's lanes.
const routeHealth = new RouteHealth();
// LunarCrush: every call goes through the key whose account has the most calls left.
const lunarcrushKeys = [...new Set([...cfg.LUNARCRUSH_API_KEYS, ...(cfg.LUNARCRUSH_API_KEY ? [cfg.LUNARCRUSH_API_KEY] : [])])];
const lunarcrush = lunarcrushKeys.length > 0 ? new Lunarcrush(lunarcrushKeys, sourceStats.track("lunarcrush", fetch), { base: cfg.LUNARCRUSH_API_BASE, reserve: cfg.LUNARCRUSH_RESERVE }) : null;
if (!lunarcrush) log.warn({}, "no LUNARCRUSH_API_KEYS: trends are measured without LunarCrush");
const nansenRing = cfg.NANSEN_API_KEYS.length > 0 ? new KeyRing(sql, "nansen", cfg.NANSEN_API_KEYS, { daily: cfg.NANSEN_DAILY_CREDITS_PER_KEY }) : null;
const nansen = nansenRing ? new Nansen(nansenRing, cfg.NANSEN_API_BASE, cfg.NANSEN_CHAINS, sourceStats.track("nansen", fetch)) : null;
// Keyless sources only; nothing keyed ever gets this fetch. Every route serves it, each source
// within its own monthly byte budget, counted in the database.
const proxyFallback = new ProxyFallback(cfg.PROXY_ROUTES, {
  capBytes: cfg.PROXY_FALLBACK_MB_PER_MONTH * 1024 * 1024,
  gdeltShare: cfg.PROXY_FALLBACK_GDELT_SHARE,
  health: routeHealth,
  store: pgFallbackUsage(sql),
  onError: (e) => log.warn({ err: e.message.slice(0, 200) }, "fallback usage could not be saved; it is kept and saved with the next batch"),
});
await proxyFallback.load().catch((e: Error) => log.warn({ err: e.message.slice(0, 200) }, "fallback usage could not be read; this month's count starts from zero"));
if (cfg.PROXY_ROUTES.length > 0) {
  const mb = (b: number) => Math.round(b / 1024 / 1024);
  log.info({ routes: cfg.PROXY_ROUTES.map(proxyHost), monthlyMb: Object.fromEntries(Object.entries(proxyFallback.budget).map(([s, b]) => [s, mb(b)])) }, "keyless fallback routes");
}
const keylessFetch = proxyFallback.wrap(fetch);
const wikipedia = new Wikipedia(cfg.WIKIMEDIA_USER_AGENT, "en.wikipedia", sourceStats.track("wikipedia", keylessFetch));
// GDELT paces itself and takes the next lane after a refusal or a failure, so it never goes through
// the fallback's own retry; its lanes spend GDELT's share of the fallback budget.
const gdelt = new Gdelt(fetch, undefined, undefined, {
  lanes: [{ id: "direct", fetch }, ...proxyFallback.lanes(fetch)].map((l) => ({ ...l, fetch: sourceStats.track("gdelt", l.fetch) })),
});
// Keyless public APIs, each on its own paced queue.
const keyless = (name: string) => ({ userAgent: cfg.WIKIMEDIA_USER_AGENT, fetchImpl: sourceStats.track(name, keylessFetch) });
const bluesky = new Bluesky(undefined, keyless("bluesky"));
const hn = new HackerNews(undefined, keyless("hn"));
const coingecko = new CoinGecko(undefined, keyless("coingecko"));
const geckoterminal = new GeckoTerminal(undefined, keyless("geckoterminal"));

// The review cascade: Claude's models first, then each model on one OpenAI-compatible endpoint, in
// order. Each answer is kept with the exact request and response bodies, whose hashes a listing records.
const providers: Provider[] = [];
if (cfg.ANTHROPIC_API_KEY) for (const model of cfg.ANTHROPIC_MODELS) providers.push(anthropicProvider({ apiKey: cfg.ANTHROPIC_API_KEY, model }));
if (cfg.AI_API_KEY) for (const model of cfg.AI_MODELS) providers.push(chatProvider({ baseUrl: cfg.AI_API_BASE, apiKey: cfg.AI_API_KEY, model }));
// One allowance of AI provider requests per UTC day, shared by the radar and pasted links.
const aiRing = new KeyRing(sql, "ai", ["daily"], { daily: cfg.AI_DAILY_CALLS });
const ai = new Ai(providers, (message, fields) => log.warn(fields, message), Date.now, aiRing);
if (!ai.enabled) log.warn({}, "no ANTHROPIC_API_KEY or AI_API_KEY: candidates are proposed without an AI review and wait for a reviewer");

const history = new IndexHistory(sql, chain);
// The indexer may share the database (its own schema) or live in another one.
const indexerSql = cfg.INDEXER_DATABASE_URL && cfg.INDEXER_DATABASE_URL !== cfg.DATABASE_URL ? connect(cfg.INDEXER_DATABASE_URL, 4) : cfg.INDEXER_DATABASE_URL ? sql : null;
const indexer = indexerSql ? new IndexerReader(indexerSql, cfg.INDEXER_SCHEMA) : null;
const autopilot = {
  store: new AutopilotStore(sql),
  service: new AutopilotService(sql, chain, history, { feeBps: cfg.BACKTEST_FEE_BPS, slippageBps: cfg.BACKTEST_SLIPPAGE_BPS }),
};
const radar = new Radar(
  store,
  wikipedia,
  ai,
  {
    ...DEFAULT_RADAR,
    narrativesEvery: cfg.NARRATIVES_EVERY,
    lunarcrushEvery: cfg.LUNARCRUSH_RADAR_EVERY,
    autoApproveConfidence: cfg.AUTO_APPROVE_CONFIDENCE,
  },
  log,
  { lunarcrush, bluesky, coingecko, geckoterminal },
);

const collector = new Collector(
  store,
  chain,
  { lunarcrush, gdelt, nansen, wikipedia, bluesky, hn },
  {
    rotation:
      cfg.ROTATION === "on"
        ? {
            maxLive: cfg.MAX_LIVE_TRENDS,
            minAgeSec: cfg.ROTATION_MIN_AGE_SEC,
            fadeRatio: cfg.ROTATION_FADE_RATIO,
            timeoutSec: cfg.ROTATION_TIMEOUT_SEC,
            listGraceSec: cfg.ROTATION_LIST_GRACE_SEC,
            staleWindowSec: cfg.ROTATION_STALE_WINDOW_SEC,
            cooldownSec: cfg.ROTATION_COOLDOWN_SEC,
            confirmNetflowUsd: cfg.CRYPTO_CONFIRM_NETFLOW_USD,
          }
        : undefined,
    lunarcrushRefreshSec: cfg.LUNARCRUSH_REFRESH_SEC,
    lunarcrushCandidateRefreshSec: cfg.LUNARCRUSH_CANDIDATE_REFRESH_SEC,
    gdeltRefreshSec: cfg.GDELT_REFRESH_SEC,
    gdeltCandidateRefreshSec: cfg.GDELT_CANDIDATE_REFRESH_SEC,
    nansenRefreshSec: cfg.NANSEN_REFRESH_SEC,
    wikipediaRefreshSec: cfg.WIKIPEDIA_REFRESH_SEC,
    // A GDELT request takes 10 to 25 s plus a 6 to 10 s gap: a few per tick, within a time budget.
    maxGdeltPerTick: Math.max(1, Math.floor(cfg.COLLECT_INTERVAL_SEC / 20)),
    // Leaves Wikimedia headroom for the radar's title checks.
    maxWikipediaPerTick: Math.max(1, Math.floor((cfg.COLLECT_INTERVAL_SEC / 60) * (hasContact(cfg.WIKIMEDIA_USER_AGENT) ? 60 : 5))),
    blueskyRefreshSec: cfg.BLUESKY_REFRESH_SEC,
    hnRefreshSec: cfg.HN_REFRESH_SEC,
    // Bluesky searches go a second apart, Hacker News up to three half a second apart: both finish well inside a tick.
    maxBlueskyPerTick: Math.max(1, Math.floor(cfg.COLLECT_INTERVAL_SEC / 6)),
    maxHnPerTick: Math.max(1, Math.floor(cfg.COLLECT_INTERVAL_SEC / 6)),
  },
  log,
);

const push = new Push(
  sql,
  cfg.VAPID_PUBLIC_KEY && cfg.VAPID_PRIVATE_KEY && cfg.VAPID_SUBJECT ? { publicKey: cfg.VAPID_PUBLIC_KEY, privateKey: cfg.VAPID_PRIVATE_KEY, subject: cfg.VAPID_SUBJECT } : null,
);
const dispatcher = new Dispatcher(sql, push);
const alerts = new Alerts(
  sql,
  push,
  () => chain.trends(),
  (trendId, sinceSec) => history.points(trendId, sinceSec),
  async (identifiers) => {
    const meta = await store.trendMeta();
    return new Map(identifiers.map((i) => [i, meta.get(i)?.displayName ?? meta.get(baseOf(i))?.displayName ?? i]));
  },
);
const tickets = cfg.ACTIVATION_TICKET_KEY
  ? new ActivationTickets(sql, { exists: (account) => chain.exists(account) }, cfg.ACTIVATION_TICKET_KEY, {
      perIpPerHour: cfg.ACTIVATION_TICKETS_PER_IP_PER_HOUR,
      perIpPerDay: cfg.ACTIVATION_TICKETS_PER_IP_PER_DAY,
      perHour: cfg.ACTIVATION_TICKETS_PER_HOUR,
      perDay: cfg.ACTIVATION_TICKETS_PER_DAY,
    },
    Date.now,
    (seed) => new SignupPuzzle(seed, { mode: cfg.SIGNUP_PUZZLE, bits: cfg.SIGNUP_PUZZLE_BITS, count: cfg.SIGNUP_PUZZLE_COUNT, maxExtraBits: cfg.SIGNUP_PUZZLE_MAX_EXTRA_BITS }),
  )
  : null;
if (tickets && tickets.address !== cfg.deployment.roles.ticketSigner) log.warn({ ticketSigner: tickets.address, configured: cfg.deployment.roles.ticketSigner }, "the ticket key is not the program's ticket signer: its tickets will be refused");
// Paid signals are committed in memos the backend's own key sends.
const memo = cfg.SIGNALS_MEMO_KEY ? new MemoSender(chain.rpc, await signerFromSeed(ed25519Seed(cfg.SIGNALS_MEMO_KEY))) : null;
const jobs = new Jobs(store, log);
const adminSessionSecret = cfg.ADMIN_SESSION_SECRET ?? randomBytes(32).toString("hex");
const system = new SystemMonitor({
  services: cfg.systemServices,
  oracleStaleSec: cfg.ORACLE_STALE_SEC,
  rotating: async () => {
    const r = await store.activeRotation();
    return new Set(r ? [r.identifier] : []);
  },
  held: async (ids, nowSec) => heldTrends(await store.latest(readingKeys(ids)), ids, nowSec),
  jobIntervals: { collector: cfg.COLLECT_INTERVAL_SEC, radar: cfg.RADAR_INTERVAL_SEC, history: cfg.HISTORY_INTERVAL_SEC, calls: 60, notify: 15 },
  refreshSec: {
    lunarcrush: cfg.LUNARCRUSH_REFRESH_SEC,
    gdelt: cfg.GDELT_REFRESH_SEC,
    nansen: cfg.NANSEN_REFRESH_SEC,
    wikipedia: cfg.WIKIPEDIA_REFRESH_SEC,
    bluesky: cfg.BLUESKY_REFRESH_SEC,
    hn: cfg.HN_REFRESH_SEC,
  },
  store,
  chain,
  rpcReport: () => chain.rpcReport(),
  indexer: indexer ? { progress: () => indexer.progress(), oracle: (nowSec?: number) => indexer.oracle(nowSec) } : null,
  lunarcrush: lunarcrush ? { status: () => lunarcrush.status(), refreshSec: cfg.LUNARCRUSH_REFRESH_SEC, candidateRefreshSec: cfg.LUNARCRUSH_CANDIDATE_REFRESH_SEC } : null,
  routes: cfg.PROXY_ROUTES,
  fallback: cfg.PROXY_FALLBACK_MB_PER_MONTH > 0 && cfg.PROXY_ROUTES.length > 0 ? () => ({ ...proxyFallback.stats, restingRoutes: proxyFallback.restingRoutes() }) : null,
  sources: {
    stats: () => sourceStats.report(),
    resting: {
      gdelt: () => !gdelt.available,
      bluesky: () => !bluesky.available,
      hn: () => !hn.available,
      coingecko: () => !coingecko.http.available,
      geckoterminal: () => !geckoterminal.http.available,
      lunarcrush: () => (lunarcrush ? !lunarcrush.available : false),
      nansen: () => (nansenRing ? nansenRing.benched() >= nansenRing.size : false),
    },
    configured: { lunarcrush: lunarcrush !== null, nansen: nansen !== null, gdelt: METHOD.gdelt.weight > 0 },
  },
  ai: { report: () => ai.report(), leftToday: () => aiRing.leftToday(), dailyCalls: cfg.AI_DAILY_CALLS },
  errors: backendErrors,
  secrets: secretsOf({
    keys: [
      ...lunarcrushKeys,
      ...cfg.HELIUS_API_KEYS,
      ...cfg.NANSEN_API_KEYS,
      cfg.AI_API_KEY,
      cfg.ORACLE_TOKEN,
      adminSessionSecret,
      cfg.VAPID_PRIVATE_KEY,
      cfg.ACTIVATION_TICKET_KEY,
      cfg.SIGNALS_MEMO_KEY,
      cfg.SIGNALS_SECRET,
    ],
    routes: cfg.PROXY_ROUTES,
    urls: [...cfg.SOLANA_RPC_URLS, cfg.DATABASE_URL, cfg.INDEXER_DATABASE_URL],
  }),
  startedAt,
});
const app = createApp({
  cfg,
  store,
  chain,
  collector,
  radar,
  ai,
  gdelt,
  feeds: { bluesky, hn, coingecko, geckoterminal, proxyFallback },
  rings: { nansen: nansenRing, ai: aiRing },
  lunarcrush: lunarcrush ? () => lunarcrush.status() : null,
  jobs,
  adminSessionSecret,
  history,
  autopilot,
  memo,
  push,
  tickets,
  indexer,
  system,
  alerts,
  // Read-only market context for trend pages, from Phoenix's public API (no key).
  phoenix: new Phoenix(),
  log,
});
const server = Bun.serve({ port: cfg.PORT, fetch: app.fetch, idleTimeout: 60 });
log.info({ port: server.port, ai: providers.map((p) => p.name), lunarcrush: lunarcrush !== null, nansenKeys: nansenRing?.size ?? 0, activationTicketSigner: tickets?.address ?? null, signalsMemo: memo?.address ?? null }, "backend listening");

const on = (job: string) => cfg.BACKGROUND === "on" && !cfg.JOBS_OFF.includes(job);
jobs.add("collector", cfg.COLLECT_INTERVAL_SEC, () => collector.tick(), { start: on("collector") });
jobs.add("radar", cfg.RADAR_INTERVAL_SEC, () => radar.tick(), { start: on("radar") });
jobs.add("history", cfg.HISTORY_INTERVAL_SEC, () => history.sync(), { start: on("history") });
jobs.add("calls", 60, () => resolveCalls(sql, chain, Math.floor(Date.now() / 1000)), { start: on("calls") });
jobs.add("signal-follows", 300, async () => ({ paused: await pauseLapsedSignalFollows(sql, Math.floor(Date.now() / 1000)) }), { start: on("signal-follows") });
jobs.add("notify", 15, () => dispatcher.tick(), { start: on("notify") });
jobs.add("alerts", 60, () => alerts.tick(), { start: on("alerts") });

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  jobs.stop();
  server.stop();
  await proxyFallback.flush().catch((e: Error) => log.warn({ err: e.message.slice(0, 200) }, "fallback usage could not be saved"));
  await sql.end({ timeout: 5 });
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
