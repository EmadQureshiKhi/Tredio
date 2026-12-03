import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { endpoints, poolTransport, listingBytes, pdas, reportBytes, thresholdSignaturesInstruction, ticketMessage, TREDIO_PROGRAM_ADDRESS } from "../src";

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
  function fakePool(keys: string[], answers: Record<string, Array<"ok" | number>>, maxWaitMs = 60_000) {
    let t = 0;
    const slept: number[] = [];
    const pool = poolTransport({ cluster: "devnet", heliusKeys: keys, now: () => t, sleep: async (ms) => void (slept.push(ms), (t += ms)), maxWaitMs });
    for (const e of pool.endpoints) {
      e.transport = (async () => {
        const a = answers[e.label]?.shift() ?? "ok";
        if (a === "ok") return { result: e.label } as never;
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

  test("other errors fail at once", async () => {
    const { call, slept } = fakePool([], { public: [500] });
    await expect(call()).rejects.toThrow("500");
    expect(slept).toEqual([]);
  });
});

import { fundingOwed, liquidationIndex, notional, pendingCumulative, pnl, rate } from "../src";

describe("perps math matches the program", () => {
  test("the program's vectors", () => {
    expect(notional(5_982_053_820_000_000_000n, 50_000_000n)).toBe(299_102_691n);
    expect(rate(3n, 1n)).toBe(250_000_000_000n);
    expect(pnl({ isLong: true, qty: 5_982_053_820_000_000_000n, entryIndex: 50_000_000n, margin: 0n, entryFunding: 0n }, 49_000_000n)).toBe(-5_982_054n);
    const m = { longQty: 5_994_005_980_000_000_000n, shortQty: 1_998_001_980_000_000_000n, cumLong: 0n, cumShort: 0n, lastTime: 1n, lastMark: 50_000_000n };
    const c = pendingCumulative(m, 86_401n);
    expect(c.cumLong).toBe(1_080_000_005_404_320_000_000_000n);
    expect(c.cumShort).toBe(-3_240_000_037_834_560_303_005_105n);
    expect(fundingOwed(m.longQty, c.cumLong)).toBe(6_473_527n);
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
