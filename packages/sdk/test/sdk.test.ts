import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { address, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, SolanaError } from "@solana/kit";
import { endpoints, failureLine, poolTransport, listingBytes, pdas, reportBytes, ResponseTooLarge, thresholdSignaturesInstruction, ticketMessage, TREDIO_PROGRAM_ADDRESS, TxError, UpstreamHttpError } from "../src";

const registry = address("11111111111111111111111111111111");

describe("signed bytes", () => {
  test("a report is the domain, the registry, the run, the time and 13 bytes per update", () => {
    const b = reportBytes(registry, 7n, 1_800_000_000n, [{ slot: 2, number: 9, index: 41_000_000n }]);
    expect(new TextDecoder().decode(b.slice(0, 16))).toBe("tredio/report/v1");
    expect(b.length).toBe(16 + 32 + 8 + 8 + 1 + 13);
    expect(b[16 + 32 + 16]).toBe(1);
  });

  test("a listing carries the identifier last", () => {
    const b = listingBytes(registry, { slot: 0, number: 1, observedAt: 1n, index: 40_000_000n, assetClass: 6, smartMoneyConfirmed: false, surfacer: registry, reviewRequestHash: new Uint8Array(32), reviewResponseHash: new Uint8Array(32), asset: "", identifier: "jensen-huang" });
    expect(new TextDecoder().decode(b.slice(-12))).toBe("jensen-huang");
    expect(b[b.length - 13]).toBe(12);
  });

  test("threshold signature offsets point at the next instruction's argument", () => {
    const ix = thresholdSignaturesInstruction([{ publicKey: new Uint8Array(32), signature: new Uint8Array(64) }], 2, 100);
    const d = ix.data!;
    const u16 = (o: number) => d[o]! | (d[o + 1]! << 8);
    expect(d[0]).toBe(1);
    expect([u16(10), u16(12), u16(14)]).toEqual([12, 100, 2]);
  });

  test("a ticket binds the program, the owner seed and the expiry", () => {
    expect(ticketMessage(TREDIO_PROGRAM_ADDRESS, new Uint8Array(32), 5n).length).toBe(18 + 32 + 32 + 8);
  });
});

describe("addresses", () => {
  test("PDAs derive", async () => {
    expect(await pdas.config()).toBeTruthy();
    expect(await pdas.series(1)).not.toBe(await pdas.series(2));
  });
});

describe("rpc pool", () => {
  test("keys come first, deduplicated, then the public endpoint; labels never hold the key", () => {
    const eps = endpoints({ cluster: "devnet", heliusKeys: ["aaaa-1111", "aaaa-1111", "bbbb-2222"] });
    expect(eps.map((e) => e.label)).toEqual(["helius:...1111", "helius:...2222", "public"]);
  });

  // A pool over fake endpoints on a fake clock: `answers` per endpoint label, each "ok" or an HTTP status.
  function fakePool(keys: string[], answers: Record<string, Array<"ok" | "drop" | "abort" | number>>, maxWaitMs = 60_000) {
    let t = 0;
    const slept: number[] = [];
    const pool = poolTransport({ cluster: "devnet", heliusKeys: keys, now: () => t, sleep: async (ms) => void (slept.push(ms), (t += ms)), maxWaitMs });
    for (const e of pool.endpoints) {
      e.transport = (async () => {
        const a = answers[e.label]?.shift() ?? "ok";
        if (a === "ok") return { result: e.label } as never;
        if (a === "drop") throw new TypeError("fetch failed");
        if (a === "abort") throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
        throw new Error(`HTTP error (${a}): refused`);
      }) as never;
    }
    const call = (method = "getAccountInfo") => pool({ payload: { method }, signal: undefined } as never) as Promise<{ result: string }>;
    return { pool, call, slept, clock: () => t };
  }

  test("a 429 on the only endpoint waits and retries, backing off from one second", async () => {
    const { call, slept } = fakePool([], { public: [429, 429, "ok"] });
    expect((await call()).result).toBe("public");
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3000);
  });

  test("a refused key is skipped for the next", async () => {
    const { call, slept } = fakePool(["aaaa-1111", "bbbb-2222"], { "helius:...1111": [429] });
    expect((await call()).result).toBe("helius:...2222");
    expect(slept).toEqual([]);
  });

  test("a bad key rests for minutes while the others serve", async () => {
    const { pool, call } = fakePool(["aaaa-1111"], { "helius:...1111": [401] });
    expect((await call()).result).toBe("public");
    expect(pool.endpoints[0]!.restUntil).toBeGreaterThanOrEqual(600_000);
  });

  test("a burst past the public endpoint's budget waits instead of going over it", async () => {
    const { call, clock } = fakePool([], {});
    for (let i = 0; i < 12; i++) await call();
    expect(clock()).toBeGreaterThanOrEqual(1500);
  });

  test("a request fails once it has waited past the deadline", async () => {
    const { call } = fakePool([], { public: Array(20).fill(429) }, 10_000);
    await expect(call()).rejects.toThrow("429");
  });

  test("a key that drops the connection or answers a server error rests briefly and the next endpoint answers", async () => {
    const { pool, call, slept } = fakePool(["aaaa-1111", "bbbb-2222"], { "helius:...1111": ["drop"], "helius:...2222": [503] });
    expect((await call()).result).toBe("public");
    expect(slept).toEqual([]);
    expect(pool.endpoints[0]!.restUntil).toBe(5_000);
    expect(pool.endpoints[1]!.restUntil).toBe(5_000);
    // A send goes on too (it carries its signature, so sending it again is safe).
    const again = fakePool(["aaaa-1111"], { "helius:...1111": ["drop"] });
    expect((await again.call("sendTransaction")).result).toBe("public");
  });

  test("a key's failure with nothing else to try fails at once instead of waiting for the key's rest", async () => {
    const pool = poolTransport({ cluster: "devnet", extraUrls: ["http://127.0.0.1:1/x"], publicFallback: false, now: () => 0, sleep: async () => {} });
    pool.endpoints[0]!.transport = (async () => {
      throw new TypeError("fetch failed");
    }) as never;
    await expect(pool({ payload: { method: "getSlot" }, signal: undefined } as never)).rejects.toThrow("fetch failed");
  });

  test("the caller's own abort fails at once, and no key rests for it", async () => {
    const { pool, call } = fakePool(["aaaa-1111"], { "helius:...1111": ["abort"] });
    await expect(call()).rejects.toThrow("aborted");
    expect(pool.endpoints[0]!.restUntil).toBe(0);
  });

  test("other errors fail at once", async () => {
    const { call, slept } = fakePool([], { public: [500] });
    await expect(call()).rejects.toThrow("500");
    expect(slept).toEqual([]);
  });
});

describe("rpc pool with Tredio's relay", () => {
  type Answer = "ok" | "declined" | "network" | "hang" | number;
  // The relay between the keys and the public endpoint, over fake transports on a fake clock (the relay's timeout is real and short).
  function relayPool(answers: Record<string, Answer[]>, keys: string[] = []) {
    let t = 0;
    const seen: Array<{ label: string; method: string }> = [];
    const pool = poolTransport({ cluster: "devnet", heliusKeys: keys, relayUrl: "https://relay.test/v1/rpc", relayTimeoutMs: 30, now: () => t, sleep: async (ms) => void (t += ms) });
    for (const e of pool.endpoints) {
      e.transport = (async (config: { payload: { method: string }; signal?: AbortSignal }) => {
        seen.push({ label: e.label, method: config.payload.method });
        const a = answers[e.label]?.shift() ?? "ok";
        if (a === "ok") return { jsonrpc: "2.0", id: 1, result: e.label };
        if (a === "declined") return { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "not carried", data: { relay: "method" } } };
        if (a === "network") throw new TypeError("fetch failed");
        if (a === "hang") return new Promise((_, reject) => config.signal?.addEventListener("abort", () => reject(config.signal?.reason)));
        throw Object.assign(new Error(`HTTP error (${a})`), { context: { statusCode: a } });
      }) as never;
    }
    const call = (method = "getAccountInfo", signal?: AbortSignal) => pool({ payload: { method }, signal } as never) as Promise<{ result?: string; error?: unknown }>;
    const relay = pool.endpoints.find((e) => e.kind === "relay")!;
    return { pool, call, seen, relay, clock: () => t };
  }

  test("the relay comes after the keys and before the public endpoint, and its label names no URL", () => {
    expect(endpoints({ cluster: "devnet", heliusKeys: ["aaaa-1111"], relayUrl: "https://api.tredio.bid/v1/rpc" }).map((e) => [e.kind, e.label])).toEqual([
      ["key", "helius:...1111"],
      ["relay", "tredio-relay"],
      ["public", "public"],
    ]);
    expect(endpoints({ cluster: "devnet", heliusKeys: ["aaaa-1111"], publicFallback: false }).map((e) => e.kind)).toEqual(["key"]);
  });

  test("reads go to the relay while it answers", async () => {
    const { call, seen } = relayPool({});
    expect((await call()).result).toBe("tredio-relay");
    expect(seen.map((s) => s.label)).toEqual(["tredio-relay"]);
  });

  test("a request the relay declines goes to the public endpoint, and the relay keeps serving the rest", async () => {
    const { call, relay } = relayPool({ "tredio-relay": ["declined"] });
    expect((await call("getBlock")).result).toBe("public");
    expect(relay.restUntil).toBe(0);
    expect((await call()).result).toBe("tredio-relay");
  });

  test("a relay that is not deployed (404), failing (500), unreachable or slow rests, and the public endpoint answers", async () => {
    for (const failure of [404, 500, "network", "hang"] as const) {
      const { call, relay, clock, seen } = relayPool({ "tredio-relay": [failure] });
      expect((await call()).result).toBe("public");
      expect(relay.restUntil - clock()).toBeGreaterThan(50_000);
      // Resting, it is not asked again.
      expect((await call()).result).toBe("public");
      expect(seen.filter((s) => s.label === "tredio-relay")).toHaveLength(1);
    }
  });

  test("a relay that rate-limits backs off as any endpoint does", async () => {
    const { call, relay, clock } = relayPool({ "tredio-relay": [429] });
    expect((await call()).result).toBe("public");
    expect(relay.restUntil - clock()).toBeLessThanOrEqual(1000);
    expect(relay.strikes).toBe(1);
  });

  test("a send never goes to the relay", async () => {
    const { call, seen } = relayPool({});
    expect((await call("sendTransaction")).result).toBe("public");
    expect(seen.map((s) => s.label)).toEqual(["public"]);
  });

  test("a caller that gives up is answered with its own abort, and the relay does not rest for it", async () => {
    const { call, relay } = relayPool({ "tredio-relay": ["hang"] });
    const stop = new AbortController();
    const pending = call("getAccountInfo", stop.signal);
    stop.abort(new Error("caller stopped"));
    await expect(pending).rejects.toThrow("caller stopped");
    expect(relay.restUntil).toBe(0);
  });
});

describe("rpc pool forwarding raw responses (the relay's upstream)", () => {
  // A stand-in RPC endpoint on a local port, as an extra endpoint, so the bytes travel over real HTTP.
  const big = '{"jsonrpc":"2.0","result":{"context":{"slot":1},"value":{"rentEpoch":18446744073709551615,"lamports":1}},"id":7}';
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as { method: string };
        if (body.method === "getProgramAccounts") return new Response("x".repeat(5000));
        if (body.method === "getBlock") return new Response("down", { status: 500 });
        return new Response(big, { headers: { "content-type": "application/json" } });
      },
    });
  });
  afterAll(() => server.stop(true));
  const pool = () => poolTransport({ cluster: "devnet", extraUrls: [`http://127.0.0.1:${server.port}/?api-key=SECRETKEY1234`], relayUrl: "https://relay.test/v1/rpc", publicFallback: false });
  const limits = { maxBytes: 4096, timeoutMs: 5_000, maxWaitMs: 1_000 };

  test("answers the endpoint's text byte for byte, numbers past 2^53 included", async () => {
    expect(await pool().forward({ method: "getAccountInfo", body: '{"jsonrpc":"2.0","id":7,"method":"getAccountInfo","params":[]}' }, limits)).toBe(big);
  });

  test("refuses an answer past the size limit, and an endpoint's HTTP error names only its status", async () => {
    await expect(pool().forward({ method: "getProgramAccounts", body: '{"jsonrpc":"2.0","id":1,"method":"getProgramAccounts","params":[]}' }, limits)).rejects.toBeInstanceOf(ResponseTooLarge);
    const err = await pool()
      .forward({ method: "getBlock", body: '{"jsonrpc":"2.0","id":1,"method":"getBlock","params":[]}' }, limits)
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(UpstreamHttpError);
    expect(String((err as Error).message)).not.toContain("SECRETKEY");
  });

  test("never forwards to the relay or the public endpoint", async () => {
    const only = poolTransport({ cluster: "devnet", relayUrl: "https://relay.test/v1/rpc" });
    await expect(only.forward({ method: "getSlot", body: "{}" }, limits)).rejects.toThrow("no RPC endpoint");
  });
});

import { exposure, fundingOwed, liquidationIndex, liveTrendCount, MAX_INDEX, notional, notionalRoom, oiCap, pendingCumulative, pnl, rate } from "../src";

describe("perps math matches the program", () => {
  test("the open interest cap's vectors (perps.rs `oi_caps`)", () => {
    const usdc = 1_000_000n;
    const p = 1_000_000n;
    const max = 1_000_000n * usdc;
    // Pool 1,000 USDC: two times the pool, scaled by the index over 100 points, never below a fifth.
    expect(oiCap(1_000n * usdc, max, 0n, 1)).toBe(400_000_000n);
    expect(oiCap(1_000n * usdc, max, 10n * p, 1)).toBe(400_000_000n);
    expect(oiCap(1_000n * usdc, max, 20n * p, 1)).toBe(400_000_000n);
    expect(oiCap(1_000n * usdc, max, 25n * p, 1)).toBe(500_000_000n);
    expect(oiCap(1_000n * usdc, max, 33_333_333n, 1)).toBe(666_666_660n);
    expect(oiCap(1_000n * usdc, max, 50n * p, 1)).toBe(1_000_000_000n);
    expect(oiCap(1_000n * usdc, max, 100n * p, 1)).toBe(2_000_000_000n);
    expect(oiCap(1_000n * usdc, max, 250n * p, 1)).toBe(2_000_000_000n);
    expect(oiCap(10_000n * usdc, max, 12_500_000n, 1)).toBe(4_000_000_000n);
    expect(oiCap(1_000_000n * usdc, max, 100n * p, 1)).toBe(1_000_000_000_000n);
    expect(oiCap(0n, max, 50n * p, 1)).toBe(0n);
    // The live trends share the pool (perps.rs `oi_caps` holds the same vectors).
    expect(oiCap(1_000n * usdc, max, 100n * p, 0)).toBe(2_000_000_000n);
    expect(oiCap(1_000n * usdc, max, 100n * p, 4)).toBe(500_000_000n);
    expect(oiCap(1_000n * usdc, max, 50n * p, 25)).toBe(40_000_000n);
    expect(oiCap(1_000n * usdc, max, 0n, 25)).toBe(16_000_000n);
    expect(liveTrendCount([{ status: 1 }, { status: 2 }, { status: 3 }, { status: 0 }])).toBe(2);
  });

  test("a side's exposure (perps.rs `exposures`) and the notional an open may still add", () => {
    const c = 10n ** 18n;
    const usdc = 1_000_000n;
    const p = 1_000_000n;
    expect(exposure(false, c, 10n * p)).toBe(10n * usdc);
    expect(exposure(true, c, 10n * p)).toBe(90n * usdc);
    expect(exposure(true, c, 50n * p)).toBe(50n * usdc);
    expect(exposure(true, c, 90n * p)).toBe(90n * usdc);
    expect(exposure(true, 3n * c, 0n)).toBe(300n * usdc);
    expect(exposure(false, 3n * c, 0n)).toBe(0n);
    expect(exposure(true, c, MAX_INDEX)).toBe(100n * usdc);
    // At 10 points with a 4,000 USDC cap: shorts may add 4,000 of notional, longs 4,000 x 10 / 90.
    expect(notionalRoom(4_000n * usdc, false, 0n, 10n * p)).toBe(4_000n * usdc);
    expect(notionalRoom(4_000n * usdc, true, 0n, 10n * p)).toBe(444_444_444n);
    // 40 long contracts held use 3,600 of it: about 44 more USDC of notional.
    expect(notionalRoom(4_000n * usdc, true, 40n * c, 10n * p)).toBe(44_444_444n);
    expect(notionalRoom(4_000n * usdc, true, 50n * c, 10n * p)).toBe(0n);
    // From 50 points up a long's notional is its exposure.
    expect(notionalRoom(4_000n * usdc, true, 10n * c, 60n * p)).toBe(3_400n * usdc);
    // What the room allows fits: the qty it buys keeps the side's exposure within the cap.
    const room = notionalRoom(4_000n * usdc, true, 7n * c, 23n * p);
    const added = (room * c) / (23n * usdc);
    expect(exposure(true, 7n * c + added, 23n * p) <= 4_000n * usdc).toBe(true);
  });


  test("the program's vectors", () => {
    expect(notional(5_982_053_820_000_000_000n, 50_000_000n)).toBe(299_102_691n);
    expect(rate(3n, 1n)).toBe(250_000_000_000n);
    expect(pnl({ isLong: true, qty: 5_982_053_820_000_000_000n, entryIndex: 50_000_000n, margin: 0n, entryFunding: 0n }, 49_000_000n)).toBe(-5_982_054n);
    const m = { longQty: 5_994_005_980_000_000_000n, shortQty: 1_998_001_980_000_000_000n, cumLong: 0n, cumShort: 0n, lastTime: 1n, lastMark: 50_000_000n };
    const c = pendingCumulative(m, 86_401n);
    expect(c.cumLong).toBe(1_080_000_005_404_320_000_000_000n);
    expect(c.cumShort).toBe(-1_080_000_005_404_320_000_000_000n);
    expect(fundingOwed(m.longQty, c.cumLong)).toBe(6_473_527n);
    expect(fundingOwed(m.shortQty, c.cumShort)).toBe(-2_157_842n);
    expect(liquidationIndex({ isLong: true, qty: 5_982_053_820_000_000_000n, entryIndex: 50_000_000n, margin: 99_700_897n, entryFunding: 0n })).toBe(37_037_037n);
  });
});

import { p256 } from "@noble/curves/nist.js";
import { sha256 as sha } from "@noble/hashes/sha2.js";
import { ownerApprovalDigest, ownerRequests, verifyPasskeyAssertion } from "../src";

describe("owner approvals", () => {
  test("a passkey assertion over the digest verifies; another challenge or rp id does not", () => {
    const sk = p256.utils.randomSecretKey();
    const pk = p256.getPublicKey(sk, true);
    const digest = ownerApprovalDigest({ cluster: "devnet", account: "acct", request: ownerRequests.linkIdentity("X"), nonce: "n", expiresAt: 1 });
    const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: Buffer.from(digest).toString("base64url"), origin: "https://tredio.bid" }));
    const auth = new Uint8Array([...sha(new TextEncoder().encode("tredio.bid")), 5, 0, 0, 0, 1]);
    const sig = p256.sign(sha(new Uint8Array([...auth, ...sha(Uint8Array.from(client))])), sk, { prehash: false });
    const a = { authenticator_data: Buffer.from(auth).toString("base64url"), client_data_json: client.toString("base64url"), signature: Buffer.from(sig).toString("hex") };
    expect(verifyPasskeyAssertion(pk, a, digest, "tredio.bid")).toBe(true);
    expect(verifyPasskeyAssertion(pk, a, new Uint8Array(32), "tredio.bid")).toBe(false);
    expect(verifyPasskeyAssertion(pk, a, digest, "evil.example")).toBe(false);
  });

  test("an approval to link an identity covers that exact address, never one that differs only in case", () => {
    const id = "GRhyQ1d5sNq3nTmbTX2RkzFjXz5pirQGRhyQ1d5sNq3n";
    const digest = (identity: string) => ownerApprovalDigest({ cluster: "devnet", account: "acct", request: ownerRequests.linkIdentity(identity), nonce: "n", expiresAt: 1 });
    expect(ownerRequests.linkIdentity(id).params).toEqual({ identity: id });
    expect(Buffer.from(digest(id)).equals(Buffer.from(digest(id.toLowerCase())))).toBe(false);
  });
});

import { fetchCurrent, programAccounts, tredio } from "../src";

describe("accounts of an older layout", () => {
  const size = tredio.getPositionSize();
  const b64 = (n: number) => Buffer.from(new Uint8Array(n)).toString("base64");
  test("fetchCurrent decodes accounts of the current size and reads older or missing ones as null", async () => {
    const rpc = { getMultipleAccounts: () => ({ send: async () => ({ value: [{ data: [b64(size), "base64"] }, { data: [b64(65), "base64"] }, null] }) }) } as never;
    const got = await fetchCurrent(rpc, ["a", "b", "c"] as never, tredio.getPositionDecoder());
    expect(got[0]).not.toBeNull();
    expect(got[1]).toBeNull();
    expect(got[2]).toBeNull();
  });
  test("programAccounts asks only for the decoder's size", async () => {
    let filters: Array<Record<string, unknown>> = [];
    const rpc = { getProgramAccounts: (_: unknown, o: { filters: typeof filters }) => ({ send: async () => ((filters = o.filters), []) }) } as never;
    await programAccounts(rpc, tredio.POSITION_DISCRIMINATOR as Uint8Array, tredio.getPositionDecoder());
    expect(filters).toContainEqual({ dataSize: BigInt(size) });
  });
});

describe("failureLine", () => {
  const logs = ["Program ComputeBudget111111111111111111111111111111 invoke [1]", "Program log: AnchorError occurred. Error Code: Paused. Error Number: 6012. Error Message: That area is paused.", "Program HLQE failed: custom program error: 0x177c"];

  test("names the program's error first, however long the message a production build of @solana/kit wrote", () => {
    const encoded = "X19jb2RlPS0zMjAwMiZhY2NvdW50cz1udWxs".repeat(40);
    const e = Object.assign(new Error(`Solana error #-32002; Decode this error by running \`npx @solana/errors decode -- -32002 '${encoded}'\``), { context: { logs } });
    expect(failureLine(e)).toBe("Paused: Solana error #-32002");
  });

  test("reads a real simulation failure's context, and a landed failure's logs", () => {
    const sim = new SolanaError(SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE, { accounts: null, logs, unitsConsumed: 1000n } as never);
    expect(failureLine(sim).startsWith("Paused: ")).toBe(true);
    expect(failureLine(new TxError("transaction failed", "sig", logs)).startsWith("Paused: transaction failed")).toBe(true);
  });

  test("falls back to failing log lines, then to the message alone, within the length", () => {
    expect(failureLine({ message: "simulation failed", context: { logs: ["Program X failed: insufficient funds"] } })).toBe("Program X failed: insufficient funds: simulation failed");
    expect(failureLine(new Error("blockhash expired"))).toBe("blockhash expired");
    expect(failureLine("x".repeat(900)).length).toBe(400);
  });
});
