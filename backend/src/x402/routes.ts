import { decodePaymentResponseHeader } from "@x402/core/http";
import { type FacilitatorClient, HTTPFacilitatorClient } from "@x402/core/server";
import { paymentMiddlewareFromConfig } from "@x402/hono";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { byIp, rateLimit } from "../api/rate-limit";
import { parseRule } from "../autopilot/routes";
import type { Rule } from "../autopilot/rules";
import type { ChainTrend } from "../chain";
import type { Config } from "../config";
import type { Sql } from "../db";
import { X402_NETWORK } from "../deployment";
import type { IndexHistory } from "../history";
import { baseOf, isNormalized, listingOf } from "../identifiers";
import type { Log } from "../log";

/**
 * Tredio's paid API for agents: x402 v2, scheme `exact` on Solana, paid in the deployment's USDC to
 * its treasury, with no sign-in. The sponsor service is the facilitator (`X402_FACILITATOR_URL`):
 * it verifies the payer's signed transfer, pays its fee and settles it, so the payer needs USDC and
 * no SOL. A route is charged only when it answers with success; the settlement's transaction
 * signature comes back in the `PAYMENT-RESPONSE` header and is recorded with the payer and amount.
 *
 * - `GET /x402`: free; the paid resources, their prices, the asset, the payee and the network.
 * - `GET /x402/trends/:identifier/history`: every index checkpoint of a trend (the free trend
 *   route shows 7 days) and every per-source reading behind it, with metric and window.
 * - `POST /x402/backtests`: an Autopilot rule backtested on a trend's real index history, without
 *   an account (the app's own backtests need a signed-in account).
 *
 * On devnet the asset is Tredio's test USDC, which x402 clients do not allow by default: an agent
 * opts in with `spendControls.allowedAssets` (network, the mint and a per-payment cap).
 */

export interface X402Deps {
  cfg: Config;
  sql: Sql;
  trends: () => Promise<ChainTrend[]>;
  history: Pick<IndexHistory, "points">;
  backtest: (rule: Rule, days: number, nowSec: number) => Promise<unknown>;
  log: Log;
  now?: () => number;
  /** Tests: a facilitator instead of the configured URL. */
  facilitator?: FacilitatorClient | null;
}

/** The most readings one history answer carries; a range narrows a longer history. */
export const MAX_READINGS = 100_000;
/** Paid-route requests per client address per minute; payments bound real use. */
export const PAID_REQUESTS_PER_MINUTE = 60;

const range = z.object({
  from: z.coerce.number().int().min(0).optional(),
  to: z.coerce.number().int().min(0).optional(),
});
const backtestBody = z.object({ rule: z.unknown(), days: z.number().int().min(1).max(30).default(7) });

const usdcText = (units: bigint) => (Number(units) / 1e6).toFixed(6).replace(/\.?0+$/, "");

export function x402Routes(d: X402Deps): Hono {
  const app = new Hono();
  const now = d.now ?? Date.now;
  const network = X402_NETWORK[d.cfg.cluster];
  const payTo = d.cfg.deployment.roles.treasury;
  const asset = d.cfg.deployment.accounts.usdcMint;
  const facilitator = d.facilitator !== undefined ? d.facilitator : d.cfg.X402_FACILITATOR_URL ? new HTTPFacilitatorClient({ url: d.cfg.X402_FACILITATOR_URL }) : null;
  const offers = {
    history: { method: "GET", path: "/v1/x402/trends/*/history", description: "Full attention index history of a trend with every per-source reading behind it, up to its last report", amount: d.cfg.X402_PRICE },
    backtest: { method: "POST", path: "/v1/x402/backtests", description: "Backtest of an Autopilot rule on a trend's real attention index history", amount: d.cfg.X402_BACKTEST_PRICE },
  } as const;
  const ip = byIp(d.cfg.TRUSTED_PROXY_HOPS);
  const limit = rateLimit(PAID_REQUESTS_PER_MINUTE, 60_000, (c) => `x402:${ip(c)}`, now);
  const off = (c: Context) => c.json({ error: "paid endpoints are not configured on this server" }, 503);

  app.get("/x402", (c) =>
    c.json({
      x402Version: 2,
      enabled: facilitator !== null,
      scheme: "exact",
      network,
      asset,
      decimals: 6,
      payTo,
      resources: [
        { method: "GET", path: "/v1/x402/trends/{identifier}/history", query: { from: "unix seconds, optional", to: "unix seconds, optional" }, description: offers.history.description, amount: offers.history.amount.toString(), usdc: usdcText(offers.history.amount) },
        { method: "POST", path: "/v1/x402/backtests", body: { rule: "an Autopilot rule", days: "1 to 30, default 7" }, description: offers.backtest.description, amount: offers.backtest.amount.toString(), usdc: usdcText(offers.backtest.amount) },
      ],
      note: d.cfg.cluster === "devnet" ? "The asset is Tredio's test USDC (from the faucet program); x402 clients accept it only when listed in spendControls.allowedAssets." : null,
    }),
  );

  // Free checks first, so nobody is asked to pay for a trend that does not exist or a rule that cannot run.
  const historyCheck: MiddlewareHandler = async (c, next) => {
    if (!facilitator) return off(c);
    const id = (c.req.param("identifier") ?? "").toLowerCase();
    if (!isNormalized(id)) return c.json({ error: "bad identifier" }, 400);
    const q = range.safeParse({ from: c.req.query("from"), to: c.req.query("to") });
    if (!q.success) return c.json({ error: "from and to are unix seconds" }, 400);
    if ((q.data.to ?? Infinity) < (q.data.from ?? 0)) return c.json({ error: "to is before from" }, 400);
    if (!listingOf(await d.trends(), id)) return c.json({ error: "no such trend" }, 404);
    await next();
  };
  const backtestCheck: MiddlewareHandler = async (c, next) => {
    if (!facilitator) return off(c);
    const body = backtestBody.safeParse(await c.req.raw.clone().json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") }, 400);
    const rule = parseRule(body.data.rule);
    if (!rule.ok) return c.json({ error: `rule: ${rule.error}` }, 400);
    await next();
  };

  // Records each settled payment from the facilitator's answer (the PAYMENT-RESPONSE header).
  const record =
    (resource: string, amount: bigint): MiddlewareHandler =>
    async (c, next) => {
      await next();
      const header = c.res.headers.get("payment-response") ?? c.res.headers.get("x-payment-response");
      if (!header || c.res.status >= 400) return;
      try {
        const s = decodePaymentResponseHeader(header);
        if (!s.success || !s.transaction) return;
        await d.sql`
          INSERT INTO x402_payments (resource, network, asset, pay_to, amount, payer, signature)
          VALUES (${resource}, ${s.network ?? network}, ${asset}, ${payTo}, ${amount.toString()}, ${s.payer ?? null}, ${s.transaction})
          ON CONFLICT (signature) DO NOTHING`;
      } catch (e) {
        d.log.warn({ err: e instanceof Error ? e.message : String(e), resource }, "x402 payment not recorded");
      }
    };

  if (facilitator) {
    const accepts = (amount: bigint) => ({ scheme: "exact", network, payTo, price: { amount: amount.toString(), asset, extra: { name: "USDC", decimals: 6 } } });
    const paywall = paymentMiddlewareFromConfig(
      {
        [`${offers.history.method} ${offers.history.path}`]: { accepts: accepts(offers.history.amount), description: offers.history.description, mimeType: "application/json" },
        [`${offers.backtest.method} ${offers.backtest.path}`]: { accepts: accepts(offers.backtest.amount), description: offers.backtest.description, mimeType: "application/json" },
      } as never,
      facilitator,
      [{ network, server: new ExactSvmScheme() }] as never,
    );
    app.use("/x402/trends/:identifier/history", limit, historyCheck, record("history", offers.history.amount), paywall);
    app.use("/x402/backtests", limit, backtestCheck, record("backtest", offers.backtest.amount), paywall);
  }

  app.get("/x402/trends/:identifier/history", async (c) => {
    if (!facilitator) return off(c);
    const id = c.req.param("identifier").toLowerCase();
    const q = range.parse({ from: c.req.query("from"), to: c.req.query("to") });
    const from = q.from ?? 0;
    const to = q.to ?? Math.floor(now() / 1000);
    // A topic that listed again (`<base>.2`) answers for its base name too, as the trend page does.
    const trend = listingOf(await d.trends(), id);
    if (!trend) return c.json({ error: "no such trend" }, 404);
    const base = baseOf(trend.identifier);
    const [index, rows] = await Promise.all([
      d.history.points(trend.id, from, to),
      // Like the free routes (store.latestAsOf), only readings taken by the trend's last report: a later
      // one is an input of the next report, and serving it would let a payer foresee that report.
      d.sql<{ source: string; metric: string; value: number; window_sec: number; observed_at: Date }[]>`
        SELECT source, metric, value, window_sec, observed_at FROM measurements
         WHERE identifier = ${base} AND observed_at >= to_timestamp(${from}) AND observed_at <= to_timestamp(${to})
           AND created_at <= to_timestamp(${trend.updatedAt})
         ORDER BY observed_at, source LIMIT ${MAX_READINGS + 1}`,
    ]);
    return c.json({
      trend: {
        identifier: trend.identifier,
        number: trend.number,
        slot: trend.slot,
        base,
        status: trend.status.toLowerCase(),
        index: trend.index,
        peakIndex: trend.peakIndex,
        createdAt: trend.createdAt,
        updatedAt: trend.updatedAt,
        reviewRequestHash: trend.reviewRequestHash,
        reviewResponseHash: trend.reviewResponseHash,
      },
      from,
      to,
      /** Every oracle checkpoint in the range (unix seconds, index points 0 to 100), oldest first. */
      index,
      /** Every collector reading of the topic in the range, oldest first. */
      readings: rows.slice(0, MAX_READINGS).map((r) => ({ source: r.source, metric: r.metric, value: r.value, windowSec: r.window_sec, observedAt: Math.floor(r.observed_at.getTime() / 1000) })),
      truncated: rows.length > MAX_READINGS,
    });
  });

  app.post("/x402/backtests", async (c) => {
    if (!facilitator) return off(c);
    const body = backtestBody.parse(await c.req.json());
    const rule = parseRule(body.rule);
    if (!rule.ok) return c.json({ error: rule.error }, 400);
    const result = await d.backtest(rule.rule, body.days, Math.floor(now() / 1000)).catch((e: Error) => e);
    // A rule the backtester cannot run (no such trend) is answered, and not charged.
    if (result instanceof Error) return c.json({ error: result.message }, 422);
    return c.json({ rule: rule.rule, days: body.days, result });
  });

  return app;
}
