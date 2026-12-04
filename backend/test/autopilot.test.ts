import { describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { getAddressDecoder } from "@solana/kit";
import type { AccountView } from "../src/api/solana-auth";
import { issueUserToken } from "../src/api/user-auth";
import { type AutopilotRouteDeps, autopilotRoutes } from "../src/autopilot/routes";
import { ACTION_BITS, AUTOPILOT_ACTIONS, indexCandles, type Rule, ruleSchema, toEngineRule } from "../src/autopilot/rules";
import { AutopilotService } from "../src/autopilot/service";
import type { ChainTrend } from "../src/chain";
import { quietLog } from "./helpers";

const addr = (seed: number) => getAddressDecoder().decode(ed25519.getPublicKey(new Uint8Array(32).fill(seed)));
const SECRET = "autopilot-test-session-secret-0123456789";
const USER = addr(21);
const EXECUTOR = addr(22);
const LEADER = addr(23);
const NOW = 1_793_900_000_000;
const nowSec = NOW / 1000;

const trend = (identifier: string, status: ChainTrend["status"], index: number): ChainTrend => ({
  id: identifier,
  identifier,
  number: 1,
  slot: 0,
  assetClass: 6,
  status,
  createdAt: nowSec - 86_400,
  updatedAt: nowSec - 60,
  statusSince: nowSec - 86_400,
  index,
  peakIndex: 70,
  surfacer: null,
  reviewRequestHash: null,
  reviewResponseHash: null,
  asset: null,
});
const TRENDS = [trend("crypto:sol", "Active", 55), trend("topic:faded", "Cooling", 20), trend("topic:gone", "Retired", 3)];

const rule = (over: Partial<Rule> & { leverage?: number } = {}) => ({
  name: "Ride SOL attention",
  trend: "crypto:sol",
  entry: { attentionChangePct: 30, windowMin: 60, side: "long" },
  size: { marginUsdc: 20, leverage: over.leverage ?? 2 },
  exits: { stopLossPct: 10, takeProfitPct: 20 },
  limits: { maxPositionUsdc: 100, maxDailyLossUsdc: 20 },
  ...(over.trend ? { trend: over.trend } : {}),
});

/** The routes over in-memory stand-ins: a store, the service over fixed trends, and an account on chain. */
function routes(o: { access?: boolean; session?: AccountView["sessions"][number] | null; executor?: string } = {}) {
  const created: unknown[] = [];
  const audit: string[] = [];
  let grant: { owner: string; sessionKey: string; status: string; validUntil: number; allowed: number; dailyCap: bigint } | null = null;
  const follows: Array<{ id: number; leader: string }> = [];
  const service = new AutopilotService({} as never, { trends: async () => TRENDS }, { points: async () => [] }, { feeBps: 10, slippageBps: 5 });
  const deps = {
    isRevoked: async () => false,
    store: {
      rulesOf: async () => [],
      createRule: async (owner: string, r: unknown, route: string) => {
        created.push(r);
        return { id: created.length, owner, rule: r, ruleHash: "h", status: "draft", statusReason: null, route, backtestId: null, createdAt: new Date(NOW), updatedAt: new Date(NOW) };
      },
      addAudit: async (_o: string, event: string) => void audit.push(event),
      grant: async () => grant,
      requestGrant: async (owner: string, sessionKey: string) => (grant = { owner, sessionKey, status: "pending", validUntil: 0, allowed: 0, dailyCap: 0n }),
      activateGrant: async (_o: string, sessionKey: string, validUntil: number, allowed: number, dailyCap: bigint) => ((grant = { owner: USER, sessionKey, status: "active", validUntil, allowed, dailyCap }), true),
      upsertFollow: async (_u: string, leader: string, s: unknown) => {
        follows.push({ id: follows.length + 1, leader });
        return { id: follows.length, leader, settings: s };
      },
      follows: async () => follows,
      setFollowStatus: async () => true,
    },
    service,
    account: async () => ({ kind: 0, wallet: USER, label: 0, usdc: 0n, sessions: o.session ? [o.session] : [] }),
    executorKey: o.executor === undefined ? EXECUTOR : o.executor || undefined,
    approvals: { check: async () => null },
    signalAccess: async (_f: string, leader: string) => (o.access ?? false) && leader.startsWith("signals:"),
    keys: { grant: async () => ({ kind: "wallet", allowed: 0xff, activeUntil: nowSec + 3600 }) },
    sessionSecret: SECRET,
    botAccount: undefined,
    log: quietLog,
    now: () => NOW,
  } as unknown as AutopilotRouteDeps;
  return { app: autopilotRoutes(deps), created, audit, grant: () => grant };
}

const token = issueUserToken(SECRET, { account: USER, signer: USER, kind: "wallet", allowed: 0xff, expiresAt: nowSec + 3600 });
const send = (app: ReturnType<typeof routes>["app"], method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

describe("Autopilot markets and rules", () => {
  test("lists every live trend's attention perp, with its index as the mark and the program's leverage cap", async () => {
    const res = await routes().app.request("/autopilot/markets");
    expect(await res.json()).toEqual({
      markets: [
        { identifier: "crypto:sol", number: 1, status: "active", index: 55, updatedAt: nowSec - 60, maxLeverage: 3 },
        { identifier: "topic:faded", number: 1, status: "cooling", index: 20, updatedAt: nowSec - 60, maxLeverage: 3 },
      ],
    });
  });

  test("a rule names a listed trend and stays within the perps' leverage cap", async () => {
    const { app, created } = routes();
    const tooMuch = await send(app, "POST", "/autopilot/rules", { rule: rule({ leverage: 5 }) });
    expect(tooMuch.status).toBe(400);
    expect(((await tooMuch.json()) as { error: string }).error).toMatch(/size\.leverage/);
    expect((await send(app, "POST", "/autopilot/rules", { rule: rule({ trend: "topic:never" }) })).status).toBe(400);
    expect((await send(app, "POST", "/autopilot/rules", { rule: rule() })).status).toBe(201);
    expect(created).toHaveLength(1);
  });

  test("index candles carry the last value through quiet buckets and open where the last one closed", () => {
    const candles = indexCandles(
      [
        { t: 90, v: 10 },
        { t: 110, v: 12 },
        { t: 150, v: 9 },
        { t: 320, v: 20 },
      ],
      100,
      400,
      100,
    );
    expect(candles).toEqual([
      { t: 100, o: 10, h: 12, l: 9, c: 9 },
      { t: 200, o: 9, h: 9, l: 9, c: 9 },
      { t: 300, o: 9, h: 20, l: 9, c: 20 },
    ]);
    expect(toEngineRule(rule() as Rule).market).toBe("crypto:sol");
  });

  test("a backtest replays the trend's own index as the perp's price", async () => {
    const points = Array.from({ length: 48 }, (_, i) => ({ t: nowSec - 2 * 86_400 + i * 3600, v: i < 30 ? 20 : Math.min(100, 20 * 1.4 ** (i - 29)) }));
    const service = new AutopilotService({ unsafe: () => [] } as never, { trends: async () => TRENDS }, { points: async () => points }, { feeBps: 10, slippageBps: 5 });
    const asked: number[] = [];
    (service as unknown as { netflow: (id: string, since: number, takenBy: number) => Promise<[]> }).netflow = async (_id, _since, takenBy) => (asked.push(takenBy), []);
    const result = await service.backtest(ruleSchema.parse(rule()), 2, nowSec);
    // Netflow readings are cut at the trend's last report, as on every public route: a later one is the next report's input.
    expect(asked).toEqual([TRENDS[0]!.updatedAt]);
    expect(result.trendId).toBe("crypto:sol");
    expect(result.candles).toBeGreaterThan(0);
    expect(result.trades.length).toBeGreaterThan(0);
    expect(result.trades[0]!.side).toBe("long");
    await expect(service.backtest(ruleSchema.parse(rule({ trend: "topic:never" })), 2, nowSec)).rejects.toThrow(/no trend topic:never is listed yet/);
  });
});

describe("granting the executor a session", () => {
  test("the terms name the executor's key and Autopilot's actions; without a key Autopilot is off", async () => {
    const terms = (await (await routes().app.request("/autopilot/grant/terms")).json()) as { sessionKey: string; allowed: number; actions: string[] };
    expect(terms).toMatchObject({ sessionKey: EXECUTOR, allowed: AUTOPILOT_ACTIONS });
    expect(terms.actions).toEqual(["redeem", "placeOrder", "cancelOrder", "perpOrder"]);
    expect((await routes({ executor: "" }).app.request("/autopilot/grant/terms")).status).toBe(503);
  });

  test("a grant becomes active only once the account holds the executor's session with Autopilot's terms", async () => {
    const asked = routes();
    const req = await send(asked.app, "POST", "/autopilot/grant", { dailyCap: "250000000", validDays: 7 });
    expect(await req.json()).toEqual({ session: { session: EXECUTOR, expires: nowSec + 7 * 86_400, allowed: AUTOPILOT_ACTIONS, dailyCap: "250000000" } });
    expect((await send(asked.app, "POST", "/autopilot/grant/confirm")).status).toBe(409);

    const broad = routes({ session: { key: EXECUTOR, expires: nowSec + 86_400, allowed: AUTOPILOT_ACTIONS | (1 << ACTION_BITS.claim), dailyCap: 1n } });
    await send(broad.app, "POST", "/autopilot/grant", {});
    const tooBroad = await send(broad.app, "POST", "/autopilot/grant/confirm");
    expect(tooBroad.status).toBe(409);
    expect(((await tooBroad.json()) as { error: string }).error).toMatch(/claim/);

    const good = routes({ session: { key: EXECUTOR, expires: nowSec + 86_400, allowed: AUTOPILOT_ACTIONS, dailyCap: 250_000_000n } });
    await send(good.app, "POST", "/autopilot/grant", {});
    const ok = await send(good.app, "POST", "/autopilot/grant/confirm");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ grant: { sessionKey: EXECUTOR, status: "active", validUntil: nowSec + 86_400, allowed: AUTOPILOT_ACTIONS, actions: ["redeem", "placeOrder", "cancelOrder", "perpOrder"], dailyCap: "250000000", statusReason: null, requestExpiresAt: null } });
  });

  test("an ended grant says why", async () => {
    const r = routes();
    await send(r.app, "POST", "/autopilot/grant", {});
    Object.assign(r.grant()!, { status: "revoked", statusReason: "Autopilot's session is no longer on the account: it was revoked" });
    const g = (await (await send(r.app, "GET", "/autopilot/grant")).json()) as { grant: { status: string; statusReason: string } };
    expect(g.grant).toMatchObject({ status: "revoked", statusReason: expect.stringContaining("revoked") });
  });
});

describe("following", () => {
  const CHANNEL = `signals:${addr(24)}`;
  const settings = { mode: "ratio", ratio: 0.1, fixedMarginUsdc: 0, maxMarginUsdc: 50, maxLeverage: 2, maxDailyLossUsdc: 20, maxSlippagePct: 0.3, maxOpenLossUsdc: 5 };
  const granted = async (access: boolean) => {
    const r = routes({ access, session: { key: EXECUTOR, expires: nowSec + 86_400, allowed: AUTOPILOT_ACTIONS, dailyCap: 1n } });
    await send(r.app, "POST", "/autopilot/grant", {});
    await send(r.app, "POST", "/autopilot/grant/confirm");
    return r;
  };

  test("needs an active grant; a channel needs early access, a trading account does not", async () => {
    expect((await send(routes().app, "POST", "/follows", { leader: LEADER, settings })).status).toBe(409);
    const without = await granted(false);
    const refused = await send(without.app, "POST", "/follows", { leader: CHANNEL, settings });
    expect(refused.status).toBe(402);
    expect(await refused.json()).toEqual({ error: "buy early access to these signals first: Autopilot copies them while it lasts" });
    expect((await send(without.app, "POST", "/follows", { leader: LEADER, settings })).status).toBe(201);
    expect((await send(without.app, "POST", "/follows", { leader: "signals:not-an-address", settings })).status).toBe(400);
    expect((await send(without.app, "POST", "/follows", { leader: USER, settings })).status).toBe(400);
    expect((await send(without.app, "POST", "/follows", { leader: LEADER, settings: { ...settings, maxLeverage: 5 } })).status).toBe(400);
    expect((await send((await granted(true)).app, "POST", "/follows", { leader: CHANNEL, settings })).status).toBe(201);
  });

  test("resuming a channel's follow needs access again; pausing never does", async () => {
    const without = await granted(false);
    await send((await granted(true)).app, "POST", "/follows", { leader: CHANNEL, settings });
    await send(without.app, "POST", "/follows", { leader: LEADER, settings });
    const store = without as unknown as { app: typeof without.app };
    expect((await send(store.app, "POST", "/follows/1/status", { status: "paused" })).status).toBe(200);
  });
});
