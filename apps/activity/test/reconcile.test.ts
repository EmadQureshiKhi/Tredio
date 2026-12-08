import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { epochOf, sealSignal, signalCommitment, viewingKey } from "@tredio/autopilot";
import { Api } from "../src/api";
import type { Persona, Social } from "../src/personas";
import { SocialAgent, SocialWorld } from "../src/social";
import type { Trader } from "../src/trader";

/**
 * The hourly reconcile against a fake API and a fake trader: the branches that only fire days into a
 * run (a follow Autopilot paused, a rule it paused, a trend leaving the board, a signal the seller's
 * perps no longer back) do what they should, and a part that is in order sends nothing.
 */

const NOW = 1_796_700_000;
const signer = (n: number) => {
  const seed = new Uint8Array(32).fill(n);
  return createKeyPairSignerFromBytes(new Uint8Array([...seed, ...ed25519.getPublicKey(seed)]));
};
const ACCOUNT = "Acct1111111111111111111111111111111111111111";
const LEADER = "Lead1111111111111111111111111111111111111111";
const EXECUTOR = "Exec1111111111111111111111111111111111111111";
const ALLOWED = 30;
const trend = (identifier: string, number: number) => ({ identifier, number, displayName: identifier, status: "active", index: 80, change24h: 1, readings: {} });

interface Route {
  (body: unknown): unknown;
}

async function setup(social: Partial<Social>, routes: Record<string, Route>, onChain: { perps?: string[] } = {}) {
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const key = `${init?.method ?? "GET"} ${u.pathname.replace(/^\/v1/, "")}${u.search}`;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    sent.push({ method: init?.method ?? "GET", path: key.split(" ")[1]!, body });
    if (key === "POST /auth/session") return Response.json({ token: "tok", expiresAt: NOW + 43_200 });
    if (key === "POST /owner-approvals") return Response.json({ nonce: "ab".repeat(32), expiresAt: NOW + 300, cluster: "devnet" });
    const route = routes[key];
    if (!route) return Response.json({ error: `no route ${key}` }, { status: 404 });
    return Response.json(route(body));
  };
  const wallet = await signer(7);
  const trader = {
    wallet,
    account: ACCOUNT,
    sessions: async () => [{ key: EXECUTOR, expires: NOW + 20 * 86_400, allowed: ALLOWED, dailyCap: 60_000_000n }],
    perpsHeld: async () => new Set(onChain.perps ?? []),
  } as unknown as Trader;
  const dir = mkdtempSync(join(tmpdir(), "reconcile-"));
  const persona = {
    name: "Test",
    handle: "tester",
    style: "momentum",
    utcOffset: 0,
    wallet: "",
    session: "",
    dailyCapUsdc: 100,
    minTradeUsdc: 2,
    maxTradeUsdc: 10,
    social: { identity: join(dir, "id.json"), bio: "Demo trader run by the Tredio team.", callsPerDay: 1, postsPerDay: 1, buys: [], copies: [], rules: 0, autopilotDailyCapUsdc: 60, ...social },
  } as Persona & { social: Social };
  const world = new SocialWorld(new Api("https://api.test", fetchImpl), () => {}, () => NOW);
  world.directory.set("leader", { account: LEADER as never, caller: (await signer(8)).address });
  const agent = new SocialAgent(persona, trader, world);
  await agent.load();
  // Profile and link in order.
  routes[`GET /callers/${agent.identity.address}?optional=1`] = () => ({ caller: { address: agent.identity.address, handle: "tester", bio: persona.social.bio, linked_account: ACCOUNT } });
  routes["GET /autopilot/grant/terms"] = () => ({ sessionKey: EXECUTOR, allowed: ALLOWED });
  routes["GET /autopilot/grant"] = () => ({ grant: { status: "active", validUntil: NOW + 20 * 86_400 } });
  routes["GET /trends"] = () => ({ trends: [trend("topic:live", 7)] });
  return { agent, world, sent, writes: () => sent.filter((s) => s.method !== "GET" && s.path !== "/auth/session" && s.path !== "/owner-approvals") };
}

describe("reconcile", () => {
  test("in order, it only reads: no profile, link, grant or follow is sent again", async () => {
    const { agent, writes, world } = await setup({ copies: [{ handle: "leader", marginUsdc: 3 }] }, { "GET /follows": () => ({ follows: [{ id: 4, leader: LEADER, status: "active" }] }) });
    await agent.reconcile();
    expect(world.errors).toEqual([]);
    expect(writes()).toEqual([]);
  });

  test("a follow Autopilot paused is resumed with the owner's approval, at most twice a day", async () => {
    const { agent, writes, world } = await setup({ copies: [{ handle: "leader", marginUsdc: 3 }] }, { "GET /follows": () => ({ follows: [{ id: 4, leader: LEADER, status: "paused", statusReason: "loss cap" }] }), "POST /follows/4/status": () => ({ ok: true }) });
    await agent.reconcile();
    expect(world.errors).toEqual([]);
    expect(writes()).toEqual([{ method: "POST", path: "/follows/4/status", body: { status: "active", approval: expect.objectContaining({ kind: "wallet" }) } }]);
    await agent.reconcile();
    expect(writes()).toHaveLength(1);
  });

  test("a rule on a trend that left the board stops, a paused one is backtested and enabled again, a surplus one stops", async () => {
    const rule = (trend: string) => ({ name: "r", trend, entry: { attentionChangePct: 0.5, windowMin: 60, minIndex: 0, smartMoney: "any", side: "long" }, size: { marginUsdc: 3, leverage: 2 }, exits: { stopLossPct: 10, takeProfitPct: 5, maxHoldMin: 240 }, limits: { maxPositionUsdc: 6, maxDailyLossUsdc: 9, cooldownMin: 60 } });
    const { agent, writes, world } = await setup(
      { rules: 1 },
      {
        "GET /follows": () => ({ follows: [] }),
        "GET /autopilot/markets": () => ({ markets: [{ identifier: "topic:live" }] }),
        "GET /autopilot/rules": () => ({
          rules: [
            { id: 1, rule: rule("topic:gone"), ruleHash: "h1", status: "enabled", statusReason: null },
            { id: 2, rule: rule("topic:live"), ruleHash: "h2", status: "paused", statusReason: "3 failures in a row" },
            { id: 3, rule: rule("topic:live"), ruleHash: "h3", status: "paused", statusReason: null },
          ],
        }),
        "POST /autopilot/rules/1/status": () => ({}),
        "POST /autopilot/rules/2/status": () => ({}),
        "POST /autopilot/rules/3/status": () => ({}),
        "POST /autopilot/backtests": () => ({ result: { stats: { trades: 1 } } }),
      },
    );
    await agent.reconcile();
    expect(world.errors).toEqual([]);
    expect(writes().map((w) => [w.path, (w.body as { status?: string }).status ?? null])).toEqual([
      ["/autopilot/rules/1/status", "stopped"],
      ["/autopilot/backtests", null],
      ["/autopilot/rules/2/status", "enabled"],
      ["/autopilot/rules/3/status", "stopped"],
    ]);
  });

  test("a seller posts a close for a signalled position its perps no longer back, and nothing for one they do", async () => {
    const secret = new Uint8Array(32).fill(9);
    const routes: Record<string, Route> = { "PUT /signals/channel": () => ({}), "POST /signals": () => ({ signal: { id: 9, commitTx: "memo-tx" } }) };
    const { agent, writes, world } = await setup({ channel: { priceUsdc: 1, periodDays: 7, revealDelaySec: 3600 } }, routes, { perps: ["8:short"] });
    const me = agent.identity.address;
    const epoch = epochOf(NOW - 600);
    const key = await viewingKey(secret, me, epoch);
    const sealed = async (market: string, side: "long" | "short") => {
      const fields = { kind: "open" as const, market, side, marginUsdc: 3, leverage: 2, note: "", issuedAt: NOW - 600 };
      const commitment = await signalCommitment(me, fields);
      return { epoch, issuedAt: NOW - 600, commitment, ...(await sealSignal(key, { leader: me, ...fields, price: 80 }, commitment)) };
    };
    const feed = [await sealed("topic:live", "long"), await sealed("topic:backed", "short")];
    routes[`GET /signals/channels`] = () => ({ channels: [{ leader: me, account: ACCOUNT, price_usdc: "1000000", period_days: 7, reveal_delay_sec: 3600 }] });
    routes[`GET /signals/${me}/keys`] = () => ({ keys: [{ epoch, key }] });
    routes[`GET /signals?leader=${me}&limit=200`] = () => ({ signals: feed });
    routes["GET /trends"] = () => ({ trends: [trend("topic:live", 7), trend("topic:backed", 8)] });
    await agent.reconcile();
    expect(world.errors).toEqual([]);
    const posted = writes().filter((w) => w.path === "/signals");
    expect(posted.map((p) => (p.body as { signal: unknown }).signal)).toEqual([{ kind: "close", market: "topic:live", side: "long", note: expect.any(String) }]);
  });
});
