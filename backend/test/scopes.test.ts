import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { getAddressDecoder } from "@solana/kit";
import { ALL_SESSION_ACTIONS, type ApiScope, apiScopes, pdas, SESSION_ACTIONS } from "@tredio/sdk";
import { Alerts } from "../src/alerts";
import { issueSession } from "../src/api/admin-auth";
import { type AppDeps, createApp } from "../src/api/app";
import { SIGNER_CHECK_TTL_MS, signInMessage } from "../src/api/user-auth";
import { AutopilotStore } from "../src/autopilot/store";
import type { ChainReader, ChainTrend } from "../src/chain";
import { loadConfig } from "../src/config";
import type { Sql } from "../src/db";
import { Push } from "../src/notify/push";
import { Store } from "../src/store";
import { quietLog, testDb } from "./helpers";

/**
 * What a signed-in token may do, through the real app: `POST /v1/auth/session` signed by the
 * account's wallet or one of its session keys (read from a stand-in chain), then every signed-in
 * route with the token it answers. The wallet owner and the app's own session (every action bit)
 * hold every scope; a narrower session reads, and backtests only if it may trade perps; a key
 * without a route's scope is refused with 403 and `code: "scope"`.
 */

const key = (seed: number) => {
  const secret = new Uint8Array(32).fill(seed);
  const address = getAddressDecoder().decode(ed25519.getPublicKey(secret));
  return { address, sign: (m: string) => Buffer.from(ed25519.sign(new TextEncoder().encode(m), secret)).toString("base64") };
};
const WALLET = key(51);
/** The app's own device session: every action bit a sign-up grants. */
const APP = key(52);
/** An agent's session that may only place perp orders. */
const PERPS = key(53);
/** A session that may only place and cancel book orders. */
const BOOK = key(55);
/** A session granted no action at all. */
const NONE = key(56);
const EXECUTOR = key(54);
const NOW = 1_794_100_000_000;
const nowSec = NOW / 1000;
const ACCOUNT = await pdas.walletAccount(WALLET.address);
const LEADER = key(57).address;
const SECRET = "scopes-test-session-secret-0123456789abcdef";
const bit = (name: keyof typeof SESSION_ACTIONS) => 1 << SESSION_ACTIONS[name];

const trend = (identifier: string): ChainTrend => ({
  id: identifier,
  identifier,
  number: 1,
  slot: 0,
  assetClass: 6,
  status: "Active",
  createdAt: nowSec - 86_400,
  updatedAt: nowSec - 60,
  statusSince: nowSec - 86_400,
  index: 55,
  peakIndex: 70,
  surfacer: null,
  reviewRequestHash: null,
  reviewResponseHash: null,
  asset: null,
});
const TRENDS = [trend("crypto:sol")];
const RULE = {
  name: "Ride SOL attention",
  trend: "crypto:sol",
  entry: { attentionChangePct: 30, windowMin: 60, side: "long" },
  size: { marginUsdc: 20, leverage: 2 },
  exits: { stopLossPct: 10, takeProfitPct: 20 },
  limits: { maxPositionUsdc: 100, maxDailyLossUsdc: 20 },
};
const PUSH_ENDPOINT = "https://fcm.googleapis.com/fcm/send/scopes-test";

/** Every route that needs a signed-in account, with the scope it declares and a body it accepts as far as the scope check. */
const ROUTES: Array<{ method: string; path: string; scope: ApiScope; body?: unknown }> = [
  { method: "GET", path: "/v1/candidates/watching", scope: "read" },
  { method: "POST", path: "/v1/candidates/1/watch", scope: "account" },
  { method: "DELETE", path: "/v1/candidates/1/watch", scope: "account" },
  { method: "POST", path: "/v1/links", scope: "account", body: { url: "https://example.com/a-trend" } },
  { method: "GET", path: "/v1/alerts", scope: "read" },
  { method: "POST", path: "/v1/alerts", scope: "account", body: { trend: "crypto:sol", kind: "above", level: 80 } },
  { method: "DELETE", path: "/v1/alerts/1", scope: "account" },
  { method: "POST", path: "/v1/push/subscriptions", scope: "account", body: { endpoint: PUSH_ENDPOINT, keys: { p256dh: "p".repeat(64), auth: "a".repeat(22) } } },
  { method: "DELETE", path: "/v1/push/subscriptions", scope: "account", body: { endpoint: PUSH_ENDPOINT } },
  { method: "POST", path: "/v1/owner-approvals", scope: "account", body: { action: "follow" } },
  { method: "POST", path: "/v1/autopilot/backtests", scope: "perps", body: { rule: RULE, days: 7 } },
  { method: "GET", path: "/v1/autopilot/rules", scope: "read" },
  { method: "POST", path: "/v1/autopilot/rules", scope: "account", body: { rule: RULE } },
  { method: "GET", path: "/v1/autopilot/rules/1", scope: "read" },
  { method: "PUT", path: "/v1/autopilot/rules/1", scope: "account", body: { rule: RULE } },
  { method: "POST", path: "/v1/autopilot/rules/1/status", scope: "account", body: { status: "paused" } },
  { method: "GET", path: "/v1/autopilot/grant", scope: "read" },
  { method: "POST", path: "/v1/autopilot/grant", scope: "account", body: {} },
  { method: "POST", path: "/v1/autopilot/grant/confirm", scope: "account", body: {} },
  { method: "GET", path: "/v1/follows", scope: "read" },
  { method: "POST", path: "/v1/follows", scope: "account", body: { leader: LEADER, settings: {} } },
  { method: "POST", path: "/v1/follows/1/status", scope: "account", body: { status: "paused" } },
  { method: "GET", path: `/v1/signals/${LEADER}/keys`, scope: "account" },
  { method: "GET", path: `/v1/signals/${LEADER}/access`, scope: "read" },
  { method: "POST", path: `/v1/signals/${LEADER}/access`, scope: "account", body: { tx: "5".repeat(88) } },
];

type Session = { key: string; expires: number; dailyCap: bigint; allowed: number };
let sessions: Session[] = [];
let clock = NOW;

function app(sql: Sql) {
  const chain = {
    account: async (a: string) => (a === ACCOUNT ? { kind: 0, wallet: WALLET.address, label: 0, passkey: null, usdc: 0n, createdAt: nowSec - 86_400, sessions } : null),
    trends: async () => TRENDS,
    registry: "DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc",
    registryState: async () => ({ signers: [] }),
    rpcReport: () => [],
    lastRunId: async () => 0n,
  } as unknown as ChainReader;
  const push = new Push(sql, null);
  const cfg = loadConfig({ DATABASE_URL: "postgres://unused", ORACLE_TOKEN: "t".repeat(32), AUTOPILOT_SESSION_KEY: EXECUTOR.address });
  const deps = {
    cfg,
    store: new Store(sql),
    chain,
    collector: { unmeasured: () => ({}) },
    radar: {},
    ai: { enabled: false, providers: [] },
    gdelt: { available: true },
    rings: { nansen: null },
    jobs: {},
    adminSessionSecret: SECRET,
    history: {},
    autopilot: {
      store: new AutopilotStore(sql),
      service: {
        trendFor: async (t: string) => TRENDS.find((x) => x.identifier === t) ?? null,
        backtest: async () => {
          throw new Error("no index history in this test");
        },
      },
    },
    push,
    alerts: new Alerts(sql, push, async () => TRENDS, async () => [], async () => new Map()),
    facilitator: null,
    oracleLog: { view: async () => ({}) },
    // Links are resolved over the network; here every fetch fails, after the sign-in check.
    fetchImpl: async () => {
      throw new Error("offline in this test");
    },
    log: quietLog,
    now: () => clock,
  } as unknown as AppDeps;
  return createApp(deps);
}

describe("signed-in routes and the key that signed in", () => {
  let sql: Sql;
  let api: ReturnType<typeof createApp>;
  beforeAll(async () => {
    sql = await testDb();
  });
  afterAll(async () => {
    await sql.end();
  });
  beforeEach(async () => {
    await sql`TRUNCATE used_signatures, revoked_tokens, autopilot_rules, autopilot_backtests, autopilot_grants, autopilot_audit, follows, attention_alerts, push_subscriptions, owner_approvals, link_requests, candidate_watches CASCADE`;
    clock = NOW;
    sessions = [
      { key: APP.address, expires: nowSec + 7 * 86_400, dailyCap: 500_000_000n, allowed: ALL_SESSION_ACTIONS },
      { key: PERPS.address, expires: nowSec + 86_400, dailyCap: 5_000_000n, allowed: bit("perpOrder") },
      { key: BOOK.address, expires: nowSec + 86_400, dailyCap: 5_000_000n, allowed: bit("placeOrder") | bit("cancelOrder") },
      { key: NONE.address, expires: nowSec + 86_400, dailyCap: 0n, allowed: 0 },
    ];
    // A fresh app per test: its rate limits and its cache of keys read on chain start empty.
    api = app(sql);
  });

  let issued = 0;
  const signIn = async (signer: ReturnType<typeof key>) => {
    const issuedAt = Math.floor(clock / 1000) - (issued++ % 200);
    const res = await api.request("/v1/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: ACCOUNT, signer: signer.address, issuedAt, signature: signer.sign(signInMessage(ACCOUNT, signer.address, issuedAt)) }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { token: string; kind: string; allowed: number; scopes: ApiScope[]; expiresAt: number };
  };
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await api.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { code?: string; needs?: string; scopes?: string[]; error?: string } };
  };
  const later = (ms: number) => {
    clock += ms;
  };

  test("V7: a session key granted only perp orders signs in, and may not write Autopilot rules or alerts in the account's name", async () => {
    const { token } = await signIn(PERPS);
    expect((await call(token, "POST", "/v1/autopilot/rules", { rule: RULE })).status).toBe(403);
    expect((await call(token, "POST", "/v1/alerts", { trend: "crypto:sol", kind: "above", level: 80 })).status).toBe(403);
  });

  test("the sign-in answers what signed and the scopes that follow: every scope for the owner and the app's session, fewer for narrower sessions", async () => {
    expect(await signIn(WALLET)).toMatchObject({ kind: "wallet", allowed: ALL_SESSION_ACTIONS, scopes: ["read", "perps", "account"] });
    expect(await signIn(APP)).toMatchObject({ kind: "session", allowed: ALL_SESSION_ACTIONS, scopes: ["read", "perps", "account"] });
    expect(await signIn(PERPS)).toMatchObject({ kind: "session", allowed: bit("perpOrder"), scopes: ["read", "perps"] });
    expect(await signIn(BOOK)).toMatchObject({ kind: "session", scopes: ["read"] });
    expect(await signIn(NONE)).toMatchObject({ kind: "session", allowed: 0, scopes: [] });
    // Every bit but one is not the app's session.
    expect(apiScopes({ kind: "session", allowed: ALL_SESSION_ACTIONS & ~bit("claim") })).toEqual(["read", "perps"]);
  });

  for (const signer of [
    { name: "the wallet owner", key: WALLET, scopes: ["read", "perps", "account"] },
    { name: "the app's own session", key: APP, scopes: ["read", "perps", "account"] },
    { name: "a perps-only session", key: PERPS, scopes: ["read", "perps"] },
    { name: "a book-only session", key: BOOK, scopes: ["read"] },
    { name: "a session with no actions", key: NONE, scopes: [] },
  ]) {
    test(`every signed-in route declares its scope: ${signer.name} reaches the routes its scopes cover and is refused the rest`, async () => {
      const { token } = await signIn(signer.key);
      for (const r of ROUTES) {
        const res = await call(token, r.method, r.path, r.body);
        const what = `${r.method} ${r.path} (${r.scope})`;
        if (signer.scopes.includes(r.scope)) {
          expect({ what, status: res.status, code: res.body.code ?? null }).toMatchObject({ what, code: expect.not.stringMatching(/^scope$/) });
          expect({ what, unauthorized: res.status === 401 }).toEqual({ what, unauthorized: false });
        } else {
          expect({ what, status: res.status, code: res.body.code, needs: res.body.needs }).toEqual({ what, status: 403, code: "scope", needs: r.scope });
        }
      }
    });
  }

  test("any signed-in key may sign itself out, and the token stops working", async () => {
    const { token } = await signIn(NONE);
    expect((await call(token, "POST", "/v1/auth/session/revoke", {})).status).toBe(200);
    expect((await call(token, "GET", "/v1/autopilot/rules")).status).toBe(401);
  });

  test("a session narrowed on chain narrows its tokens once the short cache lapses, and widening it again never widens a narrow token", async () => {
    const app = await signIn(APP);
    expect((await call(app.token, "POST", "/v1/autopilot/rules", { rule: RULE })).status).toBe(201);
    sessions = sessions.map((s) => (s.key === APP.address ? { ...s, allowed: bit("perpOrder") } : s));
    later(SIGNER_CHECK_TTL_MS + 1000);
    expect(await call(app.token, "POST", "/v1/autopilot/rules", { rule: RULE })).toMatchObject({ status: 403, body: { code: "scope", needs: "account", scopes: ["read", "perps"] } });
    expect((await call(app.token, "GET", "/v1/autopilot/rules")).status).toBe(200);
    // The perps-only session granted every bit later: its token still holds only what it signed in with.
    const perps = await signIn(PERPS);
    sessions = sessions.map((s) => (s.key === PERPS.address ? { ...s, allowed: ALL_SESSION_ACTIONS } : s));
    later(SIGNER_CHECK_TTL_MS + 1000);
    expect((await call(perps.token, "POST", "/v1/autopilot/rules", { rule: RULE })).status).toBe(403);
    // A fresh sign-in reads the new grant.
    expect((await call((await signIn(PERPS)).token, "POST", "/v1/autopilot/rules", { rule: RULE })).status).toBe(201);
  });

  test("a revoked session ends its tokens within the cache window, and an expired one at its expiry", async () => {
    const { token } = await signIn(PERPS);
    expect((await call(token, "GET", "/v1/autopilot/rules")).status).toBe(200);
    sessions = sessions.filter((s) => s.key !== PERPS.address);
    later(SIGNER_CHECK_TTL_MS + 1000);
    expect(await call(token, "GET", "/v1/autopilot/rules")).toMatchObject({ status: 401, body: { error: expect.stringMatching(/no longer active/) } });

    clock = NOW;
    sessions = [{ key: BOOK.address, expires: nowSec + 20, dailyCap: 1n, allowed: bit("placeOrder") }];
    const book = await signIn(BOOK);
    expect(book.expiresAt).toBe(nowSec + 20);
    later(10_000);
    expect((await call(book.token, "GET", "/v1/autopilot/rules")).status).toBe(200);
    later(11_000);
    expect((await call(book.token, "GET", "/v1/autopilot/rules")).status).toBe(401);
  });

  test("a token that does not record what its key was (issued before tokens did) is refused, so the app signs in again", async () => {
    const old = issueSession(SECRET, ACCOUNT, nowSec + 3600, "user", APP.address);
    expect(await call(old, "GET", "/v1/autopilot/rules")).toMatchObject({ status: 401, body: { error: "sign in first" } });
    // Nor may a token claim more bits than the program has.
    const forgedBits = issueSession(SECRET, ACCOUNT, nowSec + 3600, "user", APP.address, ["session", String(ALL_SESSION_ACTIONS + 256)]);
    expect((await call(forgedBits, "GET", "/v1/autopilot/rules")).status).toBe(401);
  });
});
