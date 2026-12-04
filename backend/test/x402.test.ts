import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import type { ChainTrend } from "../src/chain";
import { loadConfig } from "../src/config";
import type { Sql } from "../src/db";
import { loadDeployment, X402_NETWORK } from "../src/deployment";
import { x402Routes } from "../src/x402/routes";
import { quietLog, testDb } from "./helpers";

/**
 * The paid routes with a stand-in facilitator: the x402 middleware asks for payment with the
 * deployment's USDC and treasury, free checks come first, a verified payment reaches the handler,
 * a successful answer is settled and recorded with its settlement signature, and a failed answer is
 * not settled.
 */

const NOW = 1_794_000_000;
const NETWORK = X402_NETWORK.devnet;
const deployment = loadDeployment("devnet");
const FEE_PAYER = deployment.roles.sponsor;
const PAYER = "7WYovdfeTKFxBJfXrXVP9xCaKLecYG9XbY4X3hnY6r3e";

const trend: ChainTrend = {
  id: "topic:world-cup",
  identifier: "topic:world-cup",
  number: 4,
  slot: 3,
  assetClass: 6,
  status: "Active",
  createdAt: NOW - 86_400,
  updatedAt: NOW - 60,
  statusSince: NOW - 86_400,
  index: 61.5,
  peakIndex: 70,
  surfacer: null,
  reviewRequestHash: "ab".repeat(32),
  reviewResponseHash: "cd".repeat(32),
  asset: null,
};

class FakeFacilitator implements FacilitatorClient {
  verified = 0;
  settled = 0;
  valid = true;
  async getSupported() {
    return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: { [NETWORK]: [FEE_PAYER] } } as never;
  }
  async verify(_p: PaymentPayload, r: PaymentRequirements) {
    this.verified++;
    expect(r.payTo).toBe(deployment.roles.treasury);
    expect(r.asset).toBe(deployment.accounts.usdcMint);
    return this.valid ? { isValid: true, payer: PAYER } : { isValid: false, invalidReason: "insufficient_funds", payer: PAYER };
  }
  async settle() {
    this.settled++;
    return { success: true, transaction: `${"5".repeat(86)}${this.settled}`, network: NETWORK, payer: PAYER } as never;
  }
}

let sql: Sql;
let facilitator: FakeFacilitator;
const cfg = loadConfig({ DATABASE_URL: "postgres://unused", ORACLE_TOKEN: "x".repeat(16), X402_FACILITATOR_URL: "http://localhost:4100/x402" });
/** The routes mounted under /v1, as the API mounts them; requests name their path without the prefix. */
const app = (f: FacilitatorClient | null = facilitator) => {
  const mounted = new Hono().route("/v1", routes(f));
  return { request: (path: string, init?: RequestInit) => mounted.request(`/v1${path}`, init) };
};
const routes = (f: FacilitatorClient | null) =>
  x402Routes({
    cfg,
    sql,
    trends: async () => [trend],
    history: { points: async () => [{ t: NOW - 600, v: 60 }, { t: NOW - 60, v: 61.5 }] },
    backtest: async (rule) => (rule.trend === "topic:world-cup" ? { trades: [] } : Promise.reject(new Error(`no trend ${rule.trend} is listed yet`))),
    log: quietLog,
    now: () => NOW * 1000,
    facilitator: f,
  });

/** Answers the 402 the way a client does: the first accepted requirements, signed (here a stand-in payload). */
async function pay(path: string, init: RequestInit = {}, a = app()) {
  const first = await a.request(path, init);
  expect(first.status).toBe(402);
  const required = decodePaymentRequiredHeader(first.headers.get("payment-required")!);
  const payload: PaymentPayload = { x402Version: 2, accepted: required.accepts[0]!, payload: { transaction: "AQAB" } };
  return a.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), "payment-signature": encodePaymentSignatureHeader(payload) } });
}

const rule = (trendId = "topic:world-cup") => ({
  name: "Ride the final",
  trend: trendId,
  entry: { attentionChangePct: 30, windowMin: 60, side: "long" },
  size: { marginUsdc: 20, leverage: 2 },
  exits: { stopLossPct: 10, takeProfitPct: 20 },
  limits: { maxPositionUsdc: 100, maxDailyLossUsdc: 20 },
});
const backtestInit = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeAll(async () => {
  sql = await testDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  facilitator = new FakeFacilitator();
  await sql`TRUNCATE x402_payments, measurements RESTART IDENTITY`;
});

describe("paid routes", () => {
  test("the discovery route lists the paid resources, the asset, the payee and the network", async () => {
    const body = (await (await app().request("/x402")).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ x402Version: 2, enabled: true, scheme: "exact", network: NETWORK, asset: deployment.accounts.usdcMint, decimals: 6, payTo: deployment.roles.treasury });
    expect((body.resources as Array<{ path: string; amount: string; usdc: string }>).map((r) => [r.path, r.amount, r.usdc])).toEqual([
      ["/v1/x402/trends/{identifier}/history", "10000", "0.01"],
      ["/v1/x402/backtests", "20000", "0.02"],
    ]);
    expect(body.note).toMatch(/spendControls/);
  });

  test("an unpaid request gets 402 with the deployment's USDC, treasury and the facilitator's fee payer", async () => {
    const res = await app().request("/x402/trends/topic:world-cup/history");
    expect(res.status).toBe(402);
    const required = decodePaymentRequiredHeader(res.headers.get("payment-required")!);
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: NETWORK, amount: "10000", asset: deployment.accounts.usdcMint, payTo: deployment.roles.treasury });
    expect(facilitator.verified).toBe(0);
  });

  test("free checks come before payment: an unknown trend is a 404, a bad rule a 400", async () => {
    expect((await app().request("/x402/trends/topic:nothing/history")).status).toBe(404);
    expect((await app().request("/x402/trends/topic:world-cup/history?from=10&to=5")).status).toBe(400);
    const bad = await app().request("/x402/backtests", backtestInit({ rule: { ...rule(), size: { marginUsdc: 20, leverage: 9 } } }));
    expect(bad.status).toBe(400);
    expect(facilitator.verified).toBe(0);
  });

  test("a paid request gets every checkpoint and reading, is settled once and recorded", async () => {
    await sql`INSERT INTO measurements (identifier, source, metric, value, window_sec, observed_at, created_at) VALUES ('topic:world-cup', 'gdelt', 'articles', 12, 86400, to_timestamp(${NOW - 300}), to_timestamp(${NOW - 290}))`;
    const res = await pay("/x402/trends/topic:world-cup/history");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { trend: Record<string, unknown>; index: unknown[]; readings: unknown[] };
    expect(body.trend).toMatchObject({ identifier: "topic:world-cup", number: 4, slot: 3, reviewRequestHash: "ab".repeat(32), reviewResponseHash: "cd".repeat(32) });
    expect(body.index).toHaveLength(2);
    expect(body.readings).toEqual([{ source: "gdelt", metric: "articles", value: 12, windowSec: 86_400, observedAt: NOW - 300 }]);
    const receipt = decodePaymentResponseHeader(res.headers.get("payment-response")!);
    expect(receipt).toMatchObject({ success: true, payer: PAYER, network: NETWORK });
    expect(facilitator.settled).toBe(1);
    const rows = await sql<{ resource: string; amount: string; payer: string; signature: string; network: string; pay_to: string }[]>`SELECT resource, amount::text, payer, signature, network, pay_to FROM x402_payments`;
    expect([...rows]).toEqual([{ resource: "history", amount: "10000", payer: PAYER, signature: receipt.transaction, network: NETWORK, pay_to: deployment.roles.treasury }]);
  });

  test("a paid request gets no reading taken after the trend's last report: that is an input of the next report", async () => {
    // Taken before the last report (NOW - 60): already behind the index on chain.
    await sql`INSERT INTO measurements (identifier, source, metric, value, window_sec, observed_at, created_at) VALUES ('topic:world-cup', 'lunarcrush', 'creators', 136, 86400, to_timestamp(${NOW - 3_600}), to_timestamp(${NOW - 600}))`;
    // Taken 30 s after it: the free routes hold it back until a report that can use it lands, and so must the paid one.
    await sql`INSERT INTO measurements (identifier, source, metric, value, window_sec, observed_at, created_at) VALUES ('topic:world-cup', 'lunarcrush', 'creators', 9000, 86400, to_timestamp(${NOW - 90}), to_timestamp(${NOW - 30}))`;
    const res = await pay(`/x402/trends/topic:world-cup/history?to=${NOW}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { readings: Array<{ source: string; value: number }> };
    expect(body.readings.map((r) => `${r.source} ${r.value}`)).toEqual(["lunarcrush 136"]);
  });

  test("a payment the facilitator refuses is a 402 and nothing is served or recorded", async () => {
    facilitator.valid = false;
    const res = await pay("/x402/trends/topic:world-cup/history");
    expect(res.status).toBe(402);
    expect(facilitator.settled).toBe(0);
    expect((await sql`SELECT count(*)::int AS n FROM x402_payments`)[0]!.n).toBe(0);
  });

  test("backtests are paid, and a rule the backtester cannot run is answered without a charge", async () => {
    const ok = await pay("/x402/backtests", backtestInit({ rule: rule(), days: 3 }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ days: 3, result: { trades: [] } });
    const missing = await pay("/x402/backtests", backtestInit({ rule: rule("topic:elsewhere") }));
    expect(missing.status).toBe(422);
    expect(facilitator.settled).toBe(1);
    expect((await sql<{ resource: string }[]>`SELECT resource FROM x402_payments`).map((r) => r.resource)).toEqual(["backtest"]);
  });

  test("without a facilitator the paid routes are off", async () => {
    const off = app(null);
    expect(((await (await off.request("/x402")).json()) as { enabled: boolean }).enabled).toBe(false);
    expect((await off.request("/x402/trends/topic:world-cup/history")).status).toBe(503);
    expect((await off.request("/x402/backtests", backtestInit({ rule: rule() }))).status).toBe(503);
  });
});
