// The server over an in-memory MCP transport, with a stand-in chain and sender: which tools exist,
// and that trades are dry runs unless confirmed and confirmed ones pass the session and the policy.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type Address, createNoopSigner, generateKeyPairSigner } from "@solana/kit";

import type { Chain } from "../src/chain";
import { NO_POLICY, parsePolicy, type Policy, SpendGuard, SpendLedger } from "../src/policy";
import { createServer } from "../src/server";
import type { TxSender } from "../src/tx";

const NOW = 1_800_000_000;
const ACCOUNT = "9A689tQnGpDbEYxunvBokJuKoe1VN5zQULkGkhNYwgLY" as Address;

async function setup(o: { trading: boolean; policy?: Policy; allowed?: number; simulateOk?: boolean }) {
  const session = await generateKeyPairSigner();
  const calls = { simulate: 0, send: 0 };
  const series = { id: 11n, trendNumber: 1, slot: 0, window: 900n, number: 1, openedAt: BigInt(NOW - 100), expiry: BigInt(NOW + 800), openingIndex: 40_000_000n, settlementIndex: 0n, outcome: 0, upMint: ACCOUNT, downMint: ACCOUNT, market: ACCOUNT, upSupply: 0n, downSupply: 0n, backing: 0n, bump: 1 };
  const chain = {
    now: () => NOW,
    deployment: { cluster: "devnet", programs: { tredio: "HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN" }, accounts: { registry: ACCOUNT, config: ACCOUNT, pool: ACCOUNT, vault: ACCOUNT, usdcMint: ACCOUNT } },
    registryAddress: ACCOUNT,
    series: async () => series,
    tradingAccount: async () => ({ usdc: 50_000_000n, sessions: [{ key: session.address, expires: BigInt(NOW + 3600), allowed: o.allowed ?? 0xff, dailyCap: 20_000_000n, spent: 0n, day: 0n }], perpSeq: 0n }),
    rpc: { getMultipleAccounts: (a: string[]) => ({ send: async () => ({ value: a.map(() => null) }) }) },
  } as unknown as Chain;
  const sender: TxSender = {
    payer: createNoopSigner("8Y6p2utz4KwTVkNDHwvuTSWmdxgVVi8jEPv42Qv19QvU" as Address),
    sponsored: true,
    simulate: async (_ixs, watch) => {
      calls.simulate++;
      return { ok: o.simulateOk ?? true, error: o.simulateOk === false ? { code: 6005, name: "DailyCapReached", message: "x" } : null, logs: [], unitsConsumed: 1, accounts: new Map(watch.map((w) => [w, null])) };
    },
    send: async () => {
      calls.send++;
      return { signature: "5sig", ok: true, error: null, logs: [], sponsorLamports: 5000 };
    },
  };
  const guard = new SpendGuard(o.policy ?? NO_POLICY, new SpendLedger(join(mkdtempSync(join(tmpdir(), "tredio-mcp-")), "ledger.json")));
  const server = createServer({ chain, api: null, trading: o.trading ? { account: ACCOUNT, session, sender, guard } : null });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw new Error((r.content as Array<{ text: string }>)[0]!.text);
    return r.structuredContent as Record<string, unknown>;
  };
  return { client, call, calls, guard };
}

describe("tool listing", () => {
  test("reads only without a session", async () => {
    const { client } = await setup({ trading: false });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["check_review", "get_account", "get_coin", "get_index_history", "get_market", "get_perp_market", "get_status", "get_trend", "list_trends", "verify_index"]);
    for (const t of (await client.listTools()).tools) expect(t.annotations?.readOnlyHint).toBe(true);
  });
  test("trade tools with a session", async () => {
    const { client } = await setup({ trading: true });
    const tools = (await client.listTools()).tools;
    for (const n of ["buy_outcome", "sell_outcome", "mint_sets", "redeem", "open_perp", "close_perp", "add_perp_margin", "buy_coin", "sell_coin", "get_trading_policy"]) expect(tools.some((t) => t.name === n)).toBe(true);
    expect(tools.find((t) => t.name === "mint_sets")!.annotations?.readOnlyHint).toBe(false);
  });
});

describe("dry runs and confirmation", () => {
  const policy = parsePolicy({ dailyCapUsdc: "10", tools: { mint_sets: { maxUsdc: "5" } } });
  test("a dry run simulates and sends nothing", async () => {
    const { call, calls } = await setup({ trading: true, policy });
    const r = await call("mint_sets", { series: "11", amount: "2" });
    expect(r.dryRun).toBe(true);
    expect(r.wouldSucceed).toBe(true);
    expect(calls).toEqual({ simulate: 1, send: 0 });
  });
  test("confirmed without a policy that allows it: refused, nothing sent", async () => {
    const { call, calls } = await setup({ trading: true });
    const r = await call("mint_sets", { series: "11", amount: "2", confirm: true });
    expect(r.sent).toBe(false);
    expect(String(r.refused)).toContain("does not allow mint_sets");
    expect(calls.send).toBe(0);
  });
  test("confirmed above the per-call cap: refused", async () => {
    const { call, calls } = await setup({ trading: true, policy });
    const r = await call("mint_sets", { series: "11", amount: "6", confirm: true });
    expect(String(r.refused)).toContain("above mint_sets's cap");
    expect(calls.send).toBe(0);
  });
  test("the session on chain: an action it lacks, or above its daily cap", async () => {
    const lacks = await setup({ trading: true, policy, allowed: 0b100 });
    expect(String((await lacks.call("mint_sets", { series: "11", amount: "1" })).refused)).toContain("not allowed to mint_sets");
    const big = await setup({ trading: true, policy: parsePolicy({ dailyCapUsdc: "100", tools: { mint_sets: { maxUsdc: "50" } } }) });
    expect(String((await big.call("mint_sets", { series: "11", amount: "30", confirm: true })).refused)).toContain("daily cap");
    expect(lacks.calls.simulate + big.calls.send).toBe(0);
  });
  test("a trade the program would refuse is not sent, and names the error", async () => {
    const { call, calls } = await setup({ trading: true, policy, simulateOk: false });
    const r = await call("mint_sets", { series: "11", amount: "1", confirm: true });
    expect(String(r.refused)).toContain("DailyCapReached");
    expect(calls.send).toBe(0);
  });
  test("confirmed within everything: sent once and ledgered", async () => {
    const { call, calls, guard } = await setup({ trading: true, policy });
    const r = await call("mint_sets", { series: "11", amount: "2", confirm: true });
    expect(r.sent).toBe(true);
    expect(r.signature).toBe("5sig");
    expect(calls.send).toBe(1);
    const today = guard.summary();
    expect(today.trades).toHaveLength(1);
    expect(today.trades[0]!.status).toBe("sent");
    expect(today.trades[0]!.signature).toBe("5sig");
    expect(String(r.explorer)).toContain("cluster=devnet");
  });
});
