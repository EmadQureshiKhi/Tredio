import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { poolTransport, ResponseTooLarge, UpstreamHttpError } from "@tredio/sdk";
import pino from "pino";
import { type AppDeps, createApp } from "../src/api/app";
import { RELAY_LIMITS, RELAY_METHODS, type RpcRelayDeps, rpcRelayRoutes } from "../src/api/rpc-relay";
import type { ChainReader } from "../src/chain";
import { loadConfig } from "../src/config";
import { loadDeployment } from "../src/deployment";
import { quietLog } from "./helpers";

/**
 * The read-only RPC relay (POST /v1/rpc): what it carries and refuses, its limits, and that an
 * answer's bytes come back as the endpoint sent them while no upstream address (which carries a
 * key) reaches an answer or a log.
 */

const D = loadDeployment("devnet");
const TREDIO = D.programs.tredio;
const DISCRIMINATOR = { memcmp: { offset: 0, bytes: "3uGiKmsV6dT", encoding: "base58" } };
const ANSWER = '{"jsonrpc":"2.0","result":{"context":{"slot":1},"value":{"rentEpoch":18446744073709551615,"lamports":1}},"id":1}';
const req = (method: string, params?: unknown[], id: number | string = 1) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

/** The relay over a stand-in upstream that answers `ANSWER` with the request's id, recording what it forwards. */
function relay(o: Partial<RpcRelayDeps> & { answer?: (body: string) => Promise<string> | string } = {}) {
  const forwarded: string[] = [];
  let t = Date.UTC(2026, 11, 4, 12);
  const deps: RpcRelayDeps = {
    forward: async (r) => {
      forwarded.push(r.body);
      if (o.answer) return o.answer(r.body);
      return ANSWER.replace('"id":1', `"id":${JSON.stringify(JSON.parse(r.body).id)}`);
    },
    programs: [D.programs.tredio, D.programs.faucet],
    unitsPerDay: 100_000,
    trustedProxyHops: 1,
    log: quietLog,
    now: () => t,
    ...o,
  };
  const app = rpcRelayRoutes(deps);
  const post = async (body: unknown, ip = "203.0.113.7") => {
    const res = await app.request("/rpc", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: typeof body === "string" ? body : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as any, retryAfter: res.headers.get("retry-after") };
  };
  return { post, forwarded, advance: (ms: number) => void (t += ms) };
}

describe("the RPC relay carries reads", () => {
  test("a read comes back byte for byte, numbers past 2^53 included", async () => {
    const { post, forwarded } = relay();
    const r = await post(req("getAccountInfo", [TREDIO, { encoding: "base64" }]));
    expect(r.status).toBe(200);
    expect(r.text).toBe(ANSWER);
    expect(JSON.parse(forwarded[0]!)).toEqual(req("getAccountInfo", [TREDIO, { encoding: "base64" }]));
  });

  test("it carries exactly the reads the scripts and the app use, and nothing that sends", async () => {
    expect(RELAY_METHODS.sort()).toEqual(
      [
        "getAccountInfo",
        "getBalance",
        "getBlockHeight",
        "getLatestBlockhash",
        "getMinimumBalanceForRentExemption",
        "getMultipleAccounts",
        "getProgramAccounts",
        "getSignatureStatuses",
        "getSignaturesForAddress",
        "getSlot",
        "getTokenAccountBalance",
        "getTransaction",
      ].sort(),
    );
    const { post, forwarded } = relay();
    const batch = await post([req("getSlot", [], 1), req("sendTransaction", ["AQ=="], 2), req("simulateTransaction", ["AQ=="], 3), req("requestAirdrop", [TREDIO, 1], 4), req("getBlock", [1], 5), req("getBalance", [TREDIO], "six")]);
    expect(batch.json.map((x: { id: unknown }) => x.id)).toEqual([1, 2, 3, 4, 5, "six"]);
    expect(batch.json[0].result).toBeDefined();
    for (const refused of batch.json.slice(1, 5)) expect(refused.error).toMatchObject({ code: -32601, data: { relay: "method" } });
    expect(batch.json[5].result).toBeDefined();
    expect(forwarded.map((f) => JSON.parse(f).method)).toEqual(["getSlot", "getBalance"]);
  });

  test("getProgramAccounts only over Tredio's programs, narrowed to one account type; lists within Solana's own limits", async () => {
    const { post } = relay();
    expect((await post(req("getProgramAccounts", [TREDIO, { encoding: "base64", filters: [DISCRIMINATOR, { dataSize: 97 }] }]))).json.result).toBeDefined();
    const refused = async (method: string, params: unknown[]) => (await post(req(method, params))).json.error;
    expect(await refused("getProgramAccounts", [TREDIO, { encoding: "base64" }])).toMatchObject({ code: -32602, data: { relay: "params" } });
    expect(await refused("getProgramAccounts", [TREDIO, { filters: [{ dataSize: 97 }] }])).toMatchObject({ code: -32602 });
    // A memcmp at offset 0 must hold a whole 8-byte discriminator: empty or short bytes would scan every account.
    expect(await refused("getProgramAccounts", [TREDIO, { filters: [{ memcmp: { offset: 0, bytes: "" } }] }])).toMatchObject({ code: -32602 });
    expect(await refused("getProgramAccounts", [TREDIO, { filters: [{ memcmp: { offset: 0, bytes: "2" } }] }])).toMatchObject({ code: -32602 });
    expect(await refused("getProgramAccounts", [TREDIO, { filters: [{ memcmp: { offset: 0, bytes: "AAAA", encoding: "base64" } }] }])).toMatchObject({ code: -32602 });
    expect(await refused("getProgramAccounts", ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", { filters: [DISCRIMINATOR] }])).toMatchObject({ code: -32602 });
    expect(await refused("getMultipleAccounts", [Array(101).fill(TREDIO)])).toMatchObject({ code: -32602 });
    expect(await refused("getSignaturesForAddress", [TREDIO, { limit: 5000 }])).toMatchObject({ code: -32602 });
    expect(await refused("getSignatureStatuses", [Array(257).fill("x")])).toMatchObject({ code: -32602 });
  });

  test("malformed requests get JSON-RPC's own errors", async () => {
    const { post } = relay();
    expect((await post("{not json")).json.error).toMatchObject({ code: -32700 });
    expect((await post({ jsonrpc: "2.0", method: "getSlot" })).json.error).toMatchObject({ code: -32600 });
    expect((await post({ jsonrpc: "1.0", id: 1, method: "getSlot" })).json.error).toMatchObject({ code: -32600 });
    expect((await post(req("getSlot", { 0: 1 } as never))).json.error).toMatchObject({ code: -32602 });
    expect((await post([])).json.error).toMatchObject({ code: -32600 });
    expect((await post(Array.from({ length: RELAY_LIMITS.maxBatch + 1 }, (_, i) => req("getSlot", [], i)))).json.error).toMatchObject({ code: -32600 });
    const big = await post(req("getMultipleAccounts", [Array(100).fill("x".repeat(700))]));
    expect(big.status).toBe(413);
  });
});

describe("the RPC relay's limits", () => {
  test("a name the method table inherits (constructor, toString, __proto__) is refused and cannot switch the limits off (review of 2026-12-04)", async () => {
    const { post, forwarded } = relay({ limits: { perIpPerMinute: 8 } });
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      const r = await post(req(name, []));
      expect(r.json.error).toMatchObject({ code: -32601, data: { relay: "method" } });
    }
    expect(forwarded).toEqual([]);
    // Each refused request counted one unit, so three reads fit the minute's eight and the next is refused
    // (before the fix, units of NaN switched every limit off and nothing was ever refused).
    for (let i = 0; i < 3; i++) expect((await post(req("getSlot"))).status).toBe(200);
    expect((await post(req("getSlot"))).status).toBe(429);
  });

  test("per address a minute (by the address the trusted proxy saw), with Retry-After; other addresses go on", async () => {
    const { post, advance } = relay({ limits: { perIpPerMinute: 12 } });
    expect((await post(req("getProgramAccounts", [TREDIO, { filters: [DISCRIMINATOR] }]))).status).toBe(200);
    expect((await post(req("getSlot"))).status).toBe(200);
    expect((await post(req("getSlot"))).status).toBe(200);
    const over = await post(req("getSlot"));
    expect(over.status).toBe(429);
    expect(over.json.error).toMatchObject({ code: -32050, data: { relay: "rate" } });
    expect(Number(over.retryAfter)).toBeGreaterThan(0);
    // The client wrote the left entries itself; with one trusted proxy only the last one counts.
    expect((await post(req("getSlot"), "198.51.100.1, 203.0.113.9")).status).toBe(200);
    advance(60_000);
    expect((await post(req("getSlot"))).status).toBe(200);
  });

  test("overall a day, until the next UTC day; a refused request counts for nothing", async () => {
    const { post, advance } = relay({ unitsPerDay: 11 });
    expect((await post(req("getProgramAccounts", [TREDIO, { filters: [DISCRIMINATOR] }]))).status).toBe(200);
    expect((await post(req("getProgramAccounts", [TREDIO, { filters: [DISCRIMINATOR] }]))).status).toBe(429);
    expect((await post(req("getSlot"), "198.51.100.2")).status).toBe(200);
    const over = await post(req("getSlot"), "198.51.100.3");
    expect(over.status).toBe(429);
    expect(Number(over.retryAfter)).toBe(12 * 3600);
    advance(12 * 3600 * 1000);
    expect((await post(req("getSlot"))).status).toBe(200);
  });

  test("a batch counts every request in it, and one larger than the overall burst is refused outright", async () => {
    const { post } = relay({ limits: { perIpPerMinute: 5 } });
    expect((await post([req("getSlot", [], 1), req("getSlot", [], 2), req("getSlot", [], 3), req("getSlot", [], 4), req("getSlot", [], 5)])).status).toBe(200);
    expect((await post(req("getSlot"))).status).toBe(429);
    const huge = await post(Array.from({ length: 7 }, (_, i) => req("getProgramAccounts", [TREDIO, { filters: [DISCRIMINATOR] }], i)), "198.51.100.4");
    expect(huge.json.error).toMatchObject({ code: -32600 });
  });

  test("answers past the size limits and calls past the limit at once are declined, so the caller reads them elsewhere", async () => {
    const tooBig = relay({ answer: () => Promise.reject(new ResponseTooLarge(RELAY_LIMITS.maxResponseBytes)) });
    expect((await tooBig.post(req("getAccountInfo", [TREDIO]))).json.error).toMatchObject({ code: -32050, data: { relay: "size" } });
    const half = `{"jsonrpc":"2.0","id":1,"result":"${"a".repeat(600)}"}`;
    const batchCap = relay({ answer: () => half, limits: { maxBatchResponseBytes: 1000 } });
    const both = await batchCap.post([req("getSlot", [], 1), req("getSlot", [], 2)]);
    expect(both.json.filter((x: { error?: { data?: { relay?: string } } }) => x.error?.data?.relay === "size")).toHaveLength(1);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = relay({ answer: async () => (await gate, ANSWER), limits: { maxInFlight: 1 } });
    const first = slow.post(req("getSlot", [], 1));
    const second = await slow.post(req("getSlot", [], 2), "198.51.100.5");
    expect(second.json.error).toMatchObject({ code: -32050, data: { relay: "busy" } });
    release();
    expect((await first).json.result).toBeDefined();
  });

  test("off without keys or with no daily units: 503, which sends the caller elsewhere", async () => {
    expect((await relay({ forward: null }).post(req("getSlot"))).status).toBe(503);
    expect((await relay({ unitsPerDay: 0 }).post(req("getSlot"))).status).toBe(503);
  });
});

describe("the RPC relay over the API's own pool", () => {
  // A stand-in RPC endpoint whose address carries a key, as a Helius address does.
  let upstream: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    upstream = Bun.serve({
      port: 0,
      fetch: async (r) => {
        const body = (await r.json()) as { id: number; method: string };
        if (body.method === "getBalance") return new Response("upstream broke at https://example.invalid/?api-key=SECRETKEY1234", { status: 500 });
        if (body.method === "getBlockHeight") return new Response(`{"jsonrpc":"2.0","id":${body.id},"result":"${"b".repeat(5_000_000)}"}`);
        if (body.method === "getSlot") return new Response(`{"jsonrpc":"2.0","result":424242,"id":${body.id}}`);
        if (body.method === "getMinimumBalanceForRentExemption") return new Response("slow down", { status: 429 });
        return new Promise<Response>(() => {});
      },
    });
  });
  afterAll(() => upstream.stop(true));

  test("answers come through the keys and never the public endpoint; failures name neither the address nor its key, in the answer or the logs", async () => {
    const lines: string[] = [];
    const log = pino({ level: "debug" }, { write: (s: string) => void lines.push(s) });
    const pool = poolTransport({ cluster: "devnet", extraUrls: [`http://127.0.0.1:${upstream.port}/?api-key=SECRETKEY1234`] });
    const app = rpcRelayRoutes({ forward: pool.forward, programs: [TREDIO], unitsPerDay: 1_000, trustedProxyHops: 0, log, limits: { timeoutMs: 300 } });
    const post = async (body: unknown) => (await app.request("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).text();
    expect(await post(req("getSlot", [], 9))).toBe('{"jsonrpc":"2.0","result":424242,"id":9}');
    const broke = await post([req("getBalance", [TREDIO], 1), req("getBlockHeight", [], 2), req("getLatestBlockhash", [], 3)]);
    expect(JSON.parse(broke).map((x: { error: { data: { relay: string } } }) => x.error.data.relay)).toEqual(["upstream", "size", "upstream"]);
    expect(pool.endpoints.find((e) => e.kind === "public")!.calls).toBe(0);
    for (const text of [broke, ...lines]) {
      expect(text).not.toContain("SECRETKEY");
      expect(text).not.toContain("127.0.0.1");
    }
    expect(lines.some((l) => l.includes('"kind":"http 500"'))).toBe(true);
    expect(lines.some((l) => l.includes('"kind":"timeout"'))).toBe(true);
  });

  test("keys rate-limited past the short wait make the relay busy, not failed", async () => {
    const lines: string[] = [];
    const log = pino({ level: "debug" }, { write: (s: string) => void lines.push(s) });
    const pool = poolTransport({ cluster: "devnet", extraUrls: [`http://127.0.0.1:${upstream.port}/?api-key=SECRETKEY1234`] });
    const app = rpcRelayRoutes({ forward: pool.forward, programs: [TREDIO], unitsPerDay: 1_000, trustedProxyHops: 0, log, limits: { maxWaitMs: 200 } });
    const res = await app.request("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req("getMinimumBalanceForRentExemption", [100])) });
    expect(((await res.json()) as { error: { data: { relay: string } } }).error.data.relay).toBe("busy");
    expect(lines.some((l) => l.includes('"level":40'))).toBe(false);
    expect(new UpstreamHttpError(500).message).toBe("HTTP error (500)");
  });

  test("end to end with the SDK's pool: a declined request moves on without resting the relay; a limit or an off relay rests it", async () => {
    const serve = (o: Partial<RpcRelayDeps>) => {
      const routes = rpcRelayRoutes({ forward: async (r) => ANSWER.replace('"id":1', `"id":${JSON.parse(r.body).id}`), programs: [TREDIO], unitsPerDay: 1_000, trustedProxyHops: 0, log: quietLog, ...o });
      return Bun.serve({ port: 0, fetch: (r, s) => routes.fetch(new Request(r.url.replace(/\/v1\/rpc$/, "/rpc"), r), s) });
    };
    const client = (port: number) => poolTransport({ cluster: "devnet", relayUrl: `http://127.0.0.1:${port}/v1/rpc`, publicFallback: false, maxWaitMs: 50 });
    const call = (pool: ReturnType<typeof client>, method: string) => pool({ payload: req(method, method === "getBlock" ? [1] : []), signal: undefined } as never) as Promise<{ result?: unknown }>;
    const open = serve({ limits: { perIpPerMinute: 2 } });
    const pool = client(open.port!);
    const relay = pool.endpoints.find((e) => e.kind === "relay")!;
    // Declined (getBlock is not carried): with no endpoint after the relay, the request fails, and the relay does not rest.
    await expect(call(pool, "getBlock")).rejects.toThrow();
    expect(relay.restUntil).toBe(0);
    expect((await call(pool, "getSlot")).result).toBeDefined();
    // Over the address's minute: 429, and the relay rests as any rate-limited endpoint does.
    await expect(call(pool, "getSlot")).rejects.toThrow();
    expect(relay.restUntil).toBeGreaterThan(Date.now());
    open.stop(true);
    const off = serve({ forward: null });
    const offPool = client(off.port!);
    await expect(call(offPool, "getSlot")).rejects.toThrow();
    expect(offPool.endpoints.find((e) => e.kind === "relay")!.restUntil - Date.now()).toBeGreaterThan(50_000);
    off.stop(true);
  });

  test("the API mounts it at /v1/rpc, forwarding through the chain reader's pool when it holds a key", async () => {
    const forwarded: string[] = [];
    const chain = { keyed: true, pool: { forward: async (r: { body: string }) => (forwarded.push(r.body), ANSWER) } } as unknown as ChainReader;
    const deps = { cfg: loadConfig({ DATABASE_URL: "postgres://unused", ORACLE_TOKEN: "t".repeat(32) }), store: { sql: {} }, chain, autopilot: { store: {}, service: {} }, adminSessionSecret: "x".repeat(40), oracleLog: { view: async () => ({}) }, facilitator: null, log: quietLog } as unknown as AppDeps;
    const res = await createApp(deps).request("/v1/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req("getSlot")) });
    expect(await res.text()).toBe(ANSWER);
    expect(forwarded).toHaveLength(1);
    const off = { ...deps, chain: { keyed: false, pool: null } } as unknown as AppDeps;
    expect((await createApp(off).request("/v1/rpc", { method: "POST", body: JSON.stringify(req("getSlot")) })).status).toBe(503);
  });
});
