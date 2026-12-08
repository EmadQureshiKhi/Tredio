import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Address } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { equity, liquidationIndex, liveTrendCount, notional, notionalRoom, oiCap, pdas, rate, tredio } from "@tredio/sdk";
import { z } from "zod";
import type { TredioApi } from "./api";
import {
  accountJson,
  bestTick,
  type Chain,
  checkpoints,
  curveJson,
  curvePda,
  freshness,
  levels,
  NO_ADDRESS,
  perpPositionJson,
  sessionBand,
  seriesJson,
  slotJson,
  trendAccountJson,
  WINDOW_NAMES,
  windowName,
} from "./chain";
import { address, READ_ONLY, run, seriesId, trendArg, windowArg } from "./tools";
import { registerTradeTools, type TradingDeps } from "./trade";
import { checkReviewBodies, verifyIndex } from "./verify";
import { payAndFetch, type X402Deps } from "./x402";
import { fromUnits, points, tickPrice, usdc } from "./units";

/**
 * The Tredio MCP server: tools an agent uses to read and trade Tredio's attention markets, each
 * answering structured JSON. Everything that lives on chain is read from the program itself; the
 * public API adds names, readings and history when it is reachable, and every tool still answers
 * its on-chain part when it is not. Tools that send exist only when a key is configured:
 * `buy_trend_history` (an x402 payer, at most the configured USDC per call) and the trade tools
 * (trade.ts), which are dry runs unless confirmed and run within the user's trading policy.
 */

export interface ServerDeps {
  chain: Chain;
  /** The public API, or null when TREDIO_API_URL is not set. */
  api: TredioApi | null;
  x402?: X402Deps | null;
  trading?: TradingDeps | null;
  fetchImpl?: typeof fetch;
}

export const SERVER_NAME = "tredio";
export const SERVER_VERSION = "0.2.0";

type ApiPart<T> = { ok: true; data: T } | { ok: false; reason: string };

export function createServer(d: ServerDeps): McpServer {
  const chain = d.chain;
  const dep = chain.deployment;
  const cluster = dep.cluster;
  const now = () => chain.now();
  const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}${cluster === "devnet" ? "?cluster=devnet" : ""}`;
  const fromApi = async <T>(path: string, okStatuses: number[] = []): Promise<ApiPart<T>> => {
    if (!d.api) return { ok: false, reason: "TREDIO_API_URL is not set; only the on-chain part is shown" };
    try {
      return { ok: true, data: await d.api.get<T>(path, { okStatuses }) };
    } catch (e) {
      return { ok: false, reason: `the API part is unavailable: ${String((e as Error).message ?? e)}` };
    }
  };
  const apiOrNull = <T>(p: ApiPart<T>) => (p.ok ? p.data : null);
  const apiNote = (p: ApiPart<unknown>) => (p.ok ? null : p.reason);

  const tradeNames = ["buy_outcome", "sell_outcome", "mint_sets", "redeem", "open_perp", "close_perp", "add_perp_margin", "buy_coin", "sell_coin"];
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Tredio is an attention market on Solana: an oracle (a 4-of-6 threshold of signer keys, one in an attested enclave) scores internet trends from 0 to 100 into the program's registry, and trading accounts trade that index: Up/Down series (15m on devnet, 24h, 7d) on Tredio's own order book, attention perps (up to 3x) and trend coins. " +
        "Start with list_trends, then get_trend for one trend's markets, get_market for a series' book. Index values are points (0 to 100); USDC and token amounts are decimal strings. " +
        `This server reads ${cluster}${cluster === "devnet" ? " (test USDC with no value)" : ""}. verify_index checks the oracle's signatures on chain itself instead of trusting the API.` +
        (d.trading ? ` The trade tools (${tradeNames.join(", ")}) are dry runs unless confirm is true, are signed by a session key the account's owner granted, and send only within the user's trading policy; get_trading_policy shows the session, the policy and today's spend.` : "") +
        (d.x402 ? " buy_trend_history pays for full index history over x402 in USDC." : ""),
    },
  );

  server.registerTool(
    "get_status",
    {
      title: "Tredio status",
      description: "Health of Tredio on this cluster: the program ids and accounts, the oracle's signer set and threshold, its last run id and how fresh the live trends are, the program's pause flags and fees, and the API's own status (services, oracle freshness) when the API is reachable.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    run(async () => {
      const [r, cfg, trends, status] = await Promise.all([chain.registry(), chain.config(), chain.trends(), fromApi<Record<string, unknown>>("/v1/status", [503])]);
      const t = now();
      const live = trends.filter((x) => x.status !== "retired");
      const fresh = live.filter((x) => freshness(r, x.slotData, t).fresh);
      const newest = live.reduce((m, x) => Math.max(m, Number(x.slotData.updatedAt)), 0);
      const paused = ["accounts", "series", "book", "perps", "reports"].filter((_, i) => (cfg.paused & (1 << i)) !== 0);
      return {
        cluster,
        programs: dep.programs,
        accounts: dep.accounts,
        oracle: {
          signers: r.signers.slice(0, r.signerCount),
          threshold: r.threshold,
          lastRunId: r.lastRunId.toString(),
          newestObservation: newest || null,
          secondsSinceNewestObservation: newest ? t - newest : null,
          stalenessLimitSeconds: Number(r.params.stalenessLimit),
          liveTrends: live.length,
          freshTrends: fresh.length,
        },
        program: { paused, takerFeeBps: cfg.takerFeeBps, nextSeries: cfg.nextSeries.toString(), testWindowSeconds: Number(cfg.testWindow), sponsor: cfg.sponsor, treasury: cfg.treasury },
        api: status.ok ? { url: d.api!.baseUrl, status: status.data } : { url: d.api?.baseUrl ?? null, unavailable: status.reason },
      };
    }),
  );

  interface ApiTrend {
    identifier: string;
    displayName?: string;
    summary?: string;
    change24h?: number | null;
    readings?: unknown;
    keywords?: string[];
    reviewHash?: string | null;
  }

  server.registerTool(
    "list_trends",
    {
      title: "List trends",
      description: "The trends in the registry with their attention index (points, 0 to 100), peak, status (active, cooling, retired) and freshness, straight from chain; names, summaries and 24h change come from the API when it is reachable. Live trends only unless includeRetired.",
      inputSchema: { includeRetired: z.boolean().default(false).describe("also list retired trends") },
      annotations: READ_ONLY,
    },
    run(async ({ includeRetired }: { includeRetired: boolean }) => {
      const [r, trends, api] = await Promise.all([chain.registry(), chain.trends(), fromApi<{ trends: ApiTrend[] }>(`/v1/trends${includeRetired ? "?all=1" : ""}`)]);
      const byId = new Map((apiOrNull(api)?.trends ?? []).map((t) => [t.identifier, t]));
      const t = now();
      return {
        cluster,
        lastRunId: r.lastRunId.toString(),
        trends: trends
          .filter((x) => includeRetired || x.status !== "retired")
          .map((x) => {
            const a = byId.get(x.identifier);
            return { ...slotJson(r, x, t), name: a?.displayName ?? null, summary: a?.summary ?? null, change24hPct: a?.change24h ?? null };
          }),
        apiNote: apiNote(api),
      };
    }),
  );

  async function perpMarketJson(trendNumber: number, index: bigint) {
    const [m, pool, reg] = await Promise.all([tredio.fetchMaybePerpMarket(chain.rpc, await pdas.perpMarket(trendNumber)), tredio.fetchMaybePool(chain.rpc, dep.accounts.pool as Address), chain.registry()]);
    // Each side's exposure at a fill (shorts: notional; longs: the larger of notional and their gain to 100
    // points) may reach the pool's cash times 2 shared by the live trends, times the index over 100 points
    // (at least a fifth), and at most the pool's ceiling; an open past it is refunded (reason 6).
    const cap = pool.exists ? oiCap(pool.data.cash, pool.data.maxOiPerSide, index, liveTrendCount(reg.slots)) : null;
    const poolJson = pool.exists
      ? { cashUsdc: usdc(pool.data.cash), totalMarginUsdc: usdc(pool.data.totalMargin), maxOpenInterestPerSideUsdc: usdc(pool.data.maxOiPerSide), openInterestCapPerSideUsdc: usdc(cap!) }
      : null;
    // Position size (USDC) one more open may add on a side.
    const room = (isLong: boolean, qty: bigint) => (cap === null ? null : usdc(notionalRoom(cap, isLong, qty, index)));
    if (!m.exists) return { market: null, note: "no perp has been opened on this trend yet; the market account appears with the first fill", pool: poolJson, longRoomUsdc: room(true, 0n), shortRoomUsdc: room(false, 0n), maxLeverage: 3, maintenanceMarginPct: 10 };
    const x = m.data;
    const r = rate(x.longQty, x.shortQty);
    return {
      market: await pdas.perpMarket(trendNumber),
      longContracts: fromUnits(x.longQty, 18),
      shortContracts: fromUnits(x.shortQty, 18),
      longNotionalUsdc: usdc(notional(x.longQty, index)),
      shortNotionalUsdc: usdc(notional(x.shortQty, index)),
      longRoomUsdc: room(true, x.longQty),
      shortRoomUsdc: room(false, x.shortQty),
      fundingRatePerHourPct: (Number(r) / 1e18) * 3600 * 100,
      fundingPaidBy: r > 0n ? "longs" : r < 0n ? "shorts" : null,
      lastMark: points(x.lastMark),
      lastFundingAt: Number(x.lastTime),
      pool: poolJson,
      maxLeverage: 3,
      maintenanceMarginPct: 10,
    };
  }

  server.registerTool(
    "get_trend",
    {
      title: "Get a trend",
      description:
        "One trend: its registry slot (index, raw signed value, peak, status, freshness), its trend account (who surfaced it, asset class, the AI review's request and response hashes), its markets (the latest Up/Down series per window with the anchored band, the perp market, the coin's curve) and the API's description and readings when reachable. Use get_market, get_perp_market or get_coin next.",
      inputSchema: { trend: trendArg.describe("trend identifier, for example topic:world-cup, or its number such as #3") },
      annotations: READ_ONLY,
    },
    run(async ({ trend }: { trend: string }) => {
      const t = await chain.trend(trend);
      const ts = now();
      const [r, acct, windows, curve, api] = await Promise.all([
        chain.registry(),
        tredio.fetchMaybeTrend(chain.rpc, await pdas.trend(t.number)),
        chain.windows(),
        tredio.fetchMaybeCurve(chain.rpc, await curvePda(t.number)),
        fromApi<{ trend: ApiTrend }>(`/v1/trends/${encodeURIComponent(t.identifier)}`),
      ]);
      const series = await Promise.all(windows.map((w) => chain.latestSeries(t.number, w)));
      const a = apiOrNull(api)?.trend ?? null;
      return {
        ...slotJson(r, t, ts),
        trendAccount: acct.exists ? { address: acct.address, ...trendAccountJson(acct.data) } : null,
        name: a?.displayName ?? null,
        summary: a?.summary ?? null,
        keywords: a?.keywords ?? null,
        readings: a?.readings ?? null,
        markets: {
          series: series.flatMap((s) => {
            if (!s) return [];
            const band = sessionBand(r, s, ts, chain.fair);
            return [{ ...seriesJson(s, ts), sessionBand: band.tradable ? { up: band.up, down: band.down } : { closed: band.reason } }];
          }),
          perp: await perpMarketJson(t.number, t.slotData.index),
          coin: curve.exists ? { curve: curve.address, ...curveJson(curve.data) } : null,
        },
        apiNote: apiNote(api),
      };
    }),
  );

  server.registerTool(
    "get_index_history",
    {
      title: "Index history",
      description: "A trend's index over time: the registry's on-chain checkpoints (the last 96 updates, each with the oracle run that set it), and the API's longer history when reachable. Full history for any range is paid: buy_trend_history.",
      inputSchema: { trend: trendArg },
      annotations: READ_ONLY,
    },
    run(async ({ trend }: { trend: string }) => {
      const t = await chain.trend(trend);
      const api = await fromApi<{ index?: unknown; history?: unknown }>(`/v1/trends/${encodeURIComponent(t.identifier)}`);
      return {
        trend: t.identifier,
        onChain: checkpoints(t.slotData).map((c) => ({ at: Number(c.at), index: points(c.index), run: c.run.toString() })),
        api: apiOrNull(api) ? { index: apiOrNull(api)!.index ?? null } : null,
        apiNote: apiNote(api),
      };
    }),
  );

  const seriesSelector = {
    series: seriesId.optional().describe("the series id; or give trend and window"),
    trend: trendArg.optional(),
    window: windowArg.optional().describe("default the shortest window with a series open"),
  };

  server.registerTool(
    "get_market",
    {
      title: "Get an Up/Down series and its book",
      description:
        "One Up/Down series: opening index, expiry, supplies, USDC backing and settlement, and its order book read from the market account (Up and Down bids and asks by price level, best bid and ask, last trade prices, volume), the fair value implied by the index and the anchored band a session key's orders must fill inside now (fair plus or minus 0.10 USDC). Prices are USDC per token; a winning token pays 1 USDC.",
      inputSchema: { ...seriesSelector, depth: z.number().int().min(1).max(50).default(10).describe("price levels per side") },
      annotations: READ_ONLY,
    },
    run(async (a: { series?: bigint; trend?: string; window?: string; depth: number }) => {
      let s: tredio.Series | null = null;
      if (a.series !== undefined) s = await chain.series(a.series);
      else if (a.trend) {
        const t = await chain.trend(a.trend);
        const ws = a.window ? [WINDOW_NAMES[a.window]!] : await chain.windows();
        for (const w of ws) {
          const x = await chain.latestSeries(t.number, w);
          if (x && (x.outcome === 0 && now() < Number(x.expiry) || a.window)) {
            s = x;
            break;
          }
          s ??= x;
        }
      } else throw new Error("give a series id, or a trend (and optionally a window)");
      if (!s) throw new Error("no such series");
      const ts = now();
      const [r, cfg, m] = await Promise.all([chain.registry(), chain.config(), chain.market(s.market)]);
      const band = sessionBand(r, s, ts, chain.fair);
      const side = (x: "up" | "down") => {
        if (!m) return null;
        const bid = bestTick(m, x, "bids");
        const ask = bestTick(m, x, "asks");
        return { bestBid: bid === null ? null : tickPrice(bid), bestAsk: ask === null ? null : tickPrice(ask), bids: levels(m, x, "bids", a.depth), asks: levels(m, x, "asks", a.depth), lastPrice: m.lastTick[x === "up" ? 0 : 1] ? tickPrice(m.lastTick[x === "up" ? 0 : 1]!) : null };
      };
      return {
        ...seriesJson(s, ts),
        trend: await chain.ids.get(s.trendNumber),
        book: m ? { market: s.market, up: side("up"), down: side("down"), volumeUsdc: usdc(m.volumeUsdc), trades: m.trades.toString(), takerFeeBps: cfg.takerFeeBps } : null,
        fairValue: band.fairUp === null ? null : { up: usdc(band.fairUp), down: usdc(band.fairDown!) },
        sessionBand: band.tradable ? { up: band.up, down: band.down } : { closed: band.reason },
        units: "prices in USDC per token, sizes in tokens",
      };
    }),
  );

  server.registerTool(
    "get_perp_market",
    {
      title: "Get a perp market",
      description: "A trend's attention perp: open interest long and short (contracts and USDC notional) and the room left on each side under its cap (the pool's cash times 2 times the index over 100 points (at least a fifth, at most the pool's ceiling), shared among the live trends; a long counts the larger of its notional and its size times 100 minus the index), the skew funding rate and which side pays it, the last mark, the pool that takes the other side, and the rules (up to 3x, 10% maintenance, fills at the next oracle report).",
      inputSchema: { trend: trendArg },
      annotations: READ_ONLY,
    },
    run(async ({ trend }: { trend: string }) => {
      const t = await chain.trend(trend);
      const r = await chain.registry();
      return { trend: t.identifier, index: points(t.slotData.index), status: t.status, ...freshness(r, t.slotData, now()), ...(await perpMarketJson(t.number, t.slotData.index)) };
    }),
  );

  server.registerTool(
    "get_coin",
    {
      title: "Get a trend coin",
      description: "A trend's coin: its bonding curve stage (open, ready to graduate, graduated), spot price, USDC reserve, coins sold, the floor reserve that ratchets with peak attention, and the pool after graduation.",
      inputSchema: { trend: trendArg },
      annotations: READ_ONLY,
    },
    run(async ({ trend }: { trend: string }) => {
      const t = await chain.trend(trend);
      const c = await tredio.fetchMaybeCurve(chain.rpc, await curvePda(t.number));
      return { trend: t.identifier, coin: c.exists ? { curve: c.address, ...curveJson(c.data) } : null, note: c.exists ? "coins have 6 decimals; buys need an active trend with a fresh index; 1% fee on the curve" : "this trend has no coin yet" };
    }),
  );

  server.registerTool(
    "get_account",
    {
      title: "Get an account",
      description:
        "A trading account (or the account a wallet owns, given the wallet): its USDC in the program, label, owner, sessions (allowed actions, expiry, daily cap and today's spend), Up/Down positions with their series, resting orders and uncollected maker proceeds, perp positions with equity, and coin holdings; for a wallet also its SOL and USDC. Activity from the API when reachable.",
      inputSchema: { address: address.describe("a trading account address, or the wallet that owns one") },
      annotations: READ_ONLY,
    },
    run(async ({ address: input }: { address: string }) => {
      const ts = now();
      let acctAddr = input as Address;
      let wallet: Address | null = null;
      let a = await chain.tradingAccount(acctAddr);
      if (!a) {
        wallet = input as Address;
        acctAddr = await pdas.walletAccount(wallet);
        a = await chain.tradingAccount(acctAddr);
      }
      const walletJson = async (w: Address) => {
        const [ata] = await findAssociatedTokenPda({ owner: w, mint: dep.accounts.usdcMint as Address, tokenProgram: TOKEN_PROGRAM_ADDRESS });
        const [sol, tok] = await Promise.all([chain.rpc.getBalance(w).send(), chain.rpc.getTokenAccountBalance(ata).send().catch(() => null)]);
        return { address: w, sol: fromUnits(sol.value, 9), usdc: tok ? tok.value.uiAmountString : "0" };
      };
      if (!a) return { input, tradingAccount: null, wallet: await walletJson(wallet!), note: "no trading account for this address" };
      if (!wallet && a.kind === 0) wallet = a.wallet;
      const [positions, perps, holdings, r, api] = await Promise.all([
        chain.positionsOf(acctAddr),
        chain.owned(tredio.PERP_POSITION_DISCRIMINATOR, tredio.getPerpPositionDecoder(), tredio.getPerpPositionSize(), acctAddr),
        chain.owned(tredio.HOLDING_DISCRIMINATOR, tredio.getHoldingDecoder(), tredio.getHoldingSize(), acctAddr),
        chain.registry(),
        fromApi<{ items: unknown[] }>(`/v1/accounts/${acctAddr}/activity?limit=20`),
      ]);
      const held = positions.filter((p) => p.data.up > 0n || p.data.down > 0n).slice(0, 40);
      const seriesList = await Promise.all(held.map((p) => chain.series(p.data.series)));
      // Resting orders: the book has no per-owner index, so the markets of the series held are read.
      const orders: unknown[] = [];
      const seats: unknown[] = [];
      for (const s of seriesList) {
        if (!s || s.market === NO_ADDRESS) continue;
        const m = await chain.market(s.market).catch(() => null);
        if (!m) continue;
        const seat = m.seats.findIndex((x) => x.owner === acctAddr);
        if (seat < 0) continue;
        const st = m.seats[seat]!;
        if (st.usdc > 0n || st.up > 0n || st.down > 0n) seats.push({ series: s.id.toString(), usdc: usdc(st.usdc), up: usdc(st.up), down: usdc(st.down), note: "maker proceeds held in the market until collected" });
        ([["up", "bids"], ["up", "asks"], ["down", "bids"], ["down", "asks"]] as const).forEach(([side, kind], b) => {
          for (const o of m.books[b]!.slice(0, m.len[b]!)) if (o.seat === seat) orders.push({ series: s.id.toString(), side, dir: kind === "bids" ? "buy" : "sell", price: tickPrice(o.tick), size: usdc(o.size), seq: o.seq.toString() });
        });
      }
      const perpJson = await Promise.all(
        perps.map(async (p) => {
          const base = perpPositionJson(p.address, p.data);
          if (p.data.state === 0) return base;
          const slot = r.slots[p.data.slot];
          const m = await tredio.fetchMaybePerpMarket(chain.rpc, await pdas.perpMarket(p.data.trendNumber));
          if (!slot || !m.exists) return base;
          const pos = { isLong: p.data.isLong, qty: p.data.qty, entryIndex: p.data.entryIndex, margin: p.data.margin, entryFunding: p.data.entryFunding };
          const e = equity(pos, { longQty: m.data.longQty, shortQty: m.data.shortQty, cumLong: m.data.cumLong, cumShort: m.data.cumShort, lastTime: m.data.lastTime, lastMark: m.data.lastMark }, slot.index, BigInt(ts));
          return { ...base, index: points(slot.index), equityUsdc: usdc(e.equity), pnlUsdc: usdc(e.pnl), fundingOwedUsdc: usdc(e.funding), liquidationIndex: points(liquidationIndex(pos, e.funding)) };
        }),
      );
      const holdingJson = await Promise.all(
        holdings
          .filter((h) => h.data.coins > 0n)
          .map(async (h) => {
            const c = await tredio.fetchMaybeCurve(chain.rpc, await curvePda(h.data.trendNumber));
            const price = c.exists ? curveJson(c.data).spotPriceUsdc : null;
            return { trend: await chain.ids.get(h.data.trendNumber).catch(() => `#${h.data.trendNumber}`), coins: usdc(h.data.coins), spotPriceUsdc: price };
          }),
      );
      return {
        tradingAccount: accountJson(acctAddr, a, ts),
        wallet: wallet ? await walletJson(wallet) : null,
        positions: held.map((p, i) => {
          const s = seriesList[i];
          return { position: p.address, series: p.data.series.toString(), trend: s ? `#${s.trendNumber}` : null, window: s ? windowName(s.window) : null, expiry: s ? Number(s.expiry) : null, outcome: s ? seriesJson(s, ts).outcome : null, up: usdc(p.data.up), down: usdc(p.data.down) };
        }),
        openOrders: orders,
        uncollectedSeats: seats,
        perps: perpJson,
        coins: holdingJson,
        activity: apiOrNull(api)?.items ?? null,
        apiNote: apiNote(api),
      };
    }),
  );

  server.registerTool(
    "verify_index",
    {
      title: "Verify a trend's index",
      description:
        "Checks a trend's index without trusting Tredio's API: finds the newest submit_report transaction on the registry that carries the trend, verifies every Ed25519 signature in it locally, checks the signed bytes are exactly the report the registry instruction carried, that the signers are distinct members of the registry's signer set reaching its threshold, and that the trend's on-chain index came from that report (or that newer reports have moved it since). Answers the transaction, the signers and a verdict.",
      inputSchema: { trend: trendArg },
      annotations: READ_ONLY,
    },
    run(async ({ trend }: { trend: string }) => {
      const t = await chain.trend(trend);
      const v = await verifyIndex(chain, t);
      return { ...v, explorer: "report" in v && v.report ? explorer(v.report.signature) : null };
    }),
  );

  server.registerTool(
    "check_review",
    {
      title: "Check a trend's AI review",
      description: "Compares the AI review hashes the trend's listing recorded on chain (SHA-256 of the review request and of its response) with SHA-256 of the exact bodies the API serves for them. Without the API it answers the on-chain hashes and says the bodies are unavailable.",
      inputSchema: { trend: trendArg },
      annotations: READ_ONLY,
    },
    run(async ({ trend }: { trend: string }) => {
      const t = await chain.trend(trend);
      const acct = await tredio.fetchMaybeTrend(chain.rpc, await pdas.trend(t.number));
      if (!acct.exists) throw new Error(`trend account #${t.number} not found`);
      const j = trendAccountJson(acct.data);
      const onChain = { requestHash: j.reviewRequestHash, responseHash: j.reviewResponseHash };
      if (!onChain.responseHash) return { trend: t.identifier, onChain, check: null, note: "the listing recorded no review" };
      const api = await fromApi<{ request?: string; response?: string; provider?: string; model?: string; createdAt?: string }>(`/v1/reviews/${onChain.responseHash}`);
      const body = apiOrNull(api);
      const bodies = body && typeof body.request === "string" && typeof body.response === "string" ? { request: body.request, response: body.response } : null;
      return {
        trend: t.identifier,
        onChain,
        review: body ? { provider: body.provider ?? null, model: body.model ?? null, createdAt: body.createdAt ?? null } : null,
        check: checkReviewBodies(onChain, bodies),
        note: bodies ? null : apiNote(api) ?? "the API served no review bodies",
      };
    }),
  );

  if (d.x402) {
    const x402 = d.x402;
    server.registerTool(
      "buy_trend_history",
      {
        title: "Buy a trend's full index history",
        description: `Pays for a trend's full index history over x402 (USDC on ${cluster}, the exact scheme; Tredio's facilitator pays the fee) from the configured payer, never more than ${usdc(x402.maxAmount)} USDC per call. from and to are unix seconds.`,
        inputSchema: { trend: trendArg, from: z.number().int().nonnegative().optional(), to: z.number().int().nonnegative().optional() },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      run(async (a: { trend: string; from?: number; to?: number }) => {
        if (!d.api) throw new Error("TREDIO_API_URL is not set, so there is no route to pay");
        const t = await chain.trend(a.trend);
        const q = new URLSearchParams();
        if (a.from !== undefined) q.set("from", String(a.from));
        if (a.to !== undefined) q.set("to", String(a.to));
        const qs = q.toString() ? `?${q}` : "";
        const url = `${d.api.baseUrl}/v1/x402/trends/${encodeURIComponent(t.identifier)}/history${qs}`;
        const r = await payAndFetch(url, x402, cluster, dep.accounts.usdcMint, d.fetchImpl);
        const tx = (r.settlement as { transaction?: string } | null)?.transaction ?? null;
        return { trend: t.identifier, payer: x402.payer.address, ...r, explorer: tx ? explorer(tx) : null };
      }),
    );
  }

  if (d.trading) registerTradeTools(server, chain, d.trading, explorer);
  return server;
}
