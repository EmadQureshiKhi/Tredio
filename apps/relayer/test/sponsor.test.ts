import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  type Instruction,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { faucet, tredio } from "@tredio/sdk";
import { policyFor } from "../src/policy";
import { check, COMPUTE_BUDGET, MEMO, parseSignerLimits, redact, Sponsor, SponsorError, Window } from "../src/sponsor";

const PROGRAM = "HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN" as Address;
const FAUCET = "8ezGsPiLTYxdEHz7NBiJL3Rx8fDYGG4tCKNpt21iRvMx" as Address;
const TABLE = "4mWQ8z5tQhBrUuAx8dWm6pTLhC2b1n2cG3nN9W8nXv5s" as Address;
const CONFIG = "7WYovdfeTKFxBJfXrXVP9xCaKLecYG9XbY4X3hnY6r3e" as Address;
const limits = { perSignerPerHour: 10, perSignerPerDay: 10, lamportsPerSignerPerDay: 1_000_000, lamportsPerHour: 100_000_000, lamportsPerDay: 100_000_000, maxMicroLamportsPerCu: 100_000n };
const blockhash = { blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 1n };
const policy = policyFor({ tredio: PROGRAM, faucet: FAUCET, lookupTables: [TABLE] });

const data = (disc: ArrayLike<number>) => Uint8Array.from([...Array.from(disc), 1, 2, 3]);

async function build(opts: { feePayer?: Address; program?: Address; ixs?: Uint8Array[]; sign?: boolean; price?: bigint; table?: Address; memo?: string } = {}) {
  const sponsor = await generateKeyPairSigner();
  const user = await generateKeyPairSigner();
  const ixs: Instruction[] = [
    ...(opts.price !== undefined ? [{ programAddress: COMPUTE_BUDGET, accounts: [], data: Uint8Array.from([3, ...new Uint8Array(new BigUint64Array([opts.price]).buffer)]) }] : []),
    ...(opts.ixs ?? [data(tredio.DEPOSIT_DISCRIMINATOR)]).map((d) => ({
      programAddress: opts.program ?? PROGRAM,
      accounts: [
        { address: user.address, role: AccountRole.READONLY_SIGNER },
        { address: CONFIG, role: AccountRole.READONLY },
      ],
      data: d,
    })),
    ...(opts.memo !== undefined ? [{ programAddress: MEMO, accounts: [], data: new TextEncoder().encode(opts.memo) }] : []),
  ];
  let msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(opts.feePayer ?? sponsor.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions(ixs, m));
  if (opts.table) msg = compressTransactionMessageUsingAddressLookupTables(msg, { [opts.table]: [CONFIG] }) as typeof msg;
  const tx = compileTransaction(msg);
  const signed = opts.sign === false ? tx : await partiallySignTransaction([user.keyPair], tx);
  return { wire: getBase64EncodedWireTransaction(signed), sponsor: sponsor.address, user: user.address };
}

const refuses = async (p: Promise<unknown>, msg: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(SponsorError);
  expect((e as Error).message).toContain(msg);
};

describe("what the sponsor co-signs", () => {
  test("a Tredio instruction the user signed, with the sponsor as fee payer", async () => {
    const t = await build({ price: 10_000n });
    const c = await check(t.wire, t.sponsor, policy, limits);
    expect(c.signer).toBe(t.user);
    expect(c.instructions).toEqual([COMPUTE_BUDGET, "deposit"]);
  });
  test("not another fee payer, another program, a missing or bad signature, or an expensive compute price", async () => {
    const other = await generateKeyPairSigner();
    let t = await build({ feePayer: other.address });
    await refuses(check(t.wire, (await build()).sponsor, policy, limits), "fee payer");
    t = await build({ program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address });
    await refuses(check(t.wire, t.sponsor, policy, limits), "is not sponsored");
    t = await build({ sign: false });
    await refuses(check(t.wire, t.sponsor, policy, limits), "missing the signature");
    t = await build({ price: 10_000_000n });
    await refuses(check(t.wire, t.sponsor, policy, limits), "compute price");
    await refuses(check("bm90IGEgdHg=", t.sponsor, policy, limits), "not a transaction");
  });
  test("only the instructions people send: never the admin's, the oracle's or the keeper's", async () => {
    for (const disc of [tredio.SET_CONFIG_DISCRIMINATOR, tredio.SUBMIT_REPORT_DISCRIMINATOR, tredio.LIST_TREND_DISCRIMINATOR, tredio.SET_LABEL_DISCRIMINATOR, tredio.WITHDRAW_FEES_DISCRIMINATOR, tredio.SETTLE_SERIES_DISCRIMINATOR, tredio.OPEN_SERIES_DISCRIMINATOR, tredio.EXECUTE_PERP_DISCRIMINATOR]) {
      const t = await build({ ixs: [data(disc)] });
      await refuses(check(t.wire, t.sponsor, policy, limits), "instruction");
    }
    const short = await build({ ixs: [Uint8Array.from([1, 2])] });
    await refuses(check(short.wire, short.sponsor, policy, limits), "instruction");
    for (const disc of [tredio.PLACE_DISCRIMINATOR, tredio.REQUEST_OPEN_DISCRIMINATOR, tredio.OWNER_CALL_PASSKEY_DISCRIMINATOR, tredio.OPEN_PASSKEY_ACCOUNT_DISCRIMINATOR]) {
      const t = await build({ ixs: [data(disc)] });
      expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toHaveLength(1);
    }
  });
  test("the faucet's drip, and not its admin mint", async () => {
    let t = await build({ program: FAUCET, ixs: [data(faucet.DRIP_DISCRIMINATOR)] });
    expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(["drip"]);
    t = await build({ program: FAUCET, ixs: [data(faucet.ADMIN_MINT_DISCRIMINATOR)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "instruction");
  });
  test("a coin opens with the sponsor's rent only beside a buy the person signs", async () => {
    let t = await build({ ixs: [data(tredio.CREATE_CURVE_DISCRIMINATOR)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "beside buyCoin");
    t = await build({ ixs: [data(tredio.CREATE_CURVE_DISCRIMINATOR), data(tredio.BUY_COIN_DISCRIMINATOR)] });
    expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(["createCurve", "buyCoin"]);
  });
  test("a memo only beside a deposit, which it names the purpose of", async () => {
    const memo = "tredio-signals:7VKmLeader:91E8Buyer";
    let t = await build({ ixs: [data(tredio.DEPOSIT_DISCRIMINATOR)], memo });
    expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(["deposit", MEMO]);
    t = await build({ ixs: [data(tredio.PLACE_DISCRIMINATOR)], memo });
    await refuses(check(t.wire, t.sponsor, policy, limits), "beside deposit");
    t = await build({ program: FAUCET, ixs: [data(faucet.DRIP_DISCRIMINATOR)], memo });
    await refuses(check(t.wire, t.sponsor, policy, limits), "beside deposit");
  });
  test("Tredio's lookup table, and no other", async () => {
    let t = await build({ table: TABLE });
    expect((await check(t.wire, t.sponsor, policy, limits)).signer).toBe(t.user);
    t = await build({ table: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address });
    await refuses(check(t.wire, t.sponsor, policy, limits), "lookup table");
  });
  test("a sliding window counts and forgets", () => {
    let now = 0;
    const w = new Window(1000, () => now);
    w.add("a", 3);
    expect(w.sum("a")).toBe(3);
    now = 1500;
    expect(w.sum("a")).toBe(0);
  });
});

describe("budgets and failures", () => {
  // A chain that answers every simulation with a spend of 10,000 lamports and every send at once.
  function fakeRpc(fail?: Error) {
    const ok = <T>(v: T) => ({ send: async () => v });
    return {
      getBalance: () => (fail ? { send: async () => Promise.reject(fail) } : ok({ value: 1_000_000_000n })),
      simulateTransaction: () => ok({ value: { err: null, logs: [], accounts: [{ lamports: 999_990_000 }] } }),
      sendTransaction: () => ok("5ig"),
    } as never;
  }

  test("a signer with its own limits (the Autopilot executor) goes past the default per-signer budget", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const executor = await generateKeyPairSigner();
    const small = { ...limits, perSignerPerHour: 1, perSignerPerDay: 1 };
    const s = new Sponsor({ rpc: fakeRpc(), sponsor: sponsorKey, policy, limits: small, signerLimits: new Map([[executor.address, { perHour: 100, perDay: 1000, lamportsPerDay: 1e9 }]]) });
    const signed = async (who: Awaited<ReturnType<typeof generateKeyPairSigner>>) => {
      const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(sponsorKey.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions([{ programAddress: PROGRAM, accounts: [{ address: who.address, role: AccountRole.READONLY_SIGNER }], data: data(tredio.REQUEST_OPEN_DISCRIMINATOR) }], m));
      return getBase64EncodedWireTransaction(await partiallySignTransaction([who.keyPair], compileTransaction(msg)));
    };
    for (let i = 0; i < 5; i++) await s.sponsor(await signed(executor));
    expect(s.usage(executor.address).lastDay).toBe(5);
    const person = await generateKeyPairSigner();
    await s.sponsor(await signed(person));
    await refuses(s.sponsor(await signed(person)), "reached its sponsored transactions");
  });

  test("an RPC failure is logged with its keys redacted and answered as 503", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const sponsorKey = await generateKeyPairSigner();
    const s = new Sponsor({ rpc: fakeRpc(new Error("fetch failed: https://devnet.helius-rpc.com/?api-key=0123456789abcdef")), sponsor: sponsorKey, policy, limits, log: (f, m) => logs.push({ ...f, msg: m }) });
    const user = await generateKeyPairSigner();
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(sponsorKey.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions([{ programAddress: PROGRAM, accounts: [{ address: user.address, role: AccountRole.READONLY_SIGNER }], data: data(tredio.DEPOSIT_DISCRIMINATOR) }], m));
    const wire = getBase64EncodedWireTransaction(await partiallySignTransaction([user.keyPair], compileTransaction(msg)));
    const e = await s.sponsor(wire).then(() => null, (x) => x as SponsorError);
    expect(e?.status).toBe(503);
    expect(e?.message).not.toContain("0123456789abcdef");
    const line = logs.find((l) => l.msg === "could not sponsor");
    expect(line?.status).toBe(503);
    expect(JSON.stringify(line)).not.toContain("0123456789abcdef");
  });

  test("signer limits parse, and a malformed entry is refused", () => {
    const m = parseSignerLimits("AbC:600:10000:2, XyZ:1:2:0.01");
    expect(m.get("AbC")).toEqual({ perHour: 600, perDay: 10_000, lamportsPerDay: 2_000_000_000 });
    expect(m.size).toBe(2);
    expect(() => parseSignerLimits("AbC:600")).toThrow();
    expect(parseSignerLimits(undefined).size).toBe(0);
  });

  test("redaction covers query keys and long path tokens", () => {
    expect(redact("https://devnet.helius-rpc.com/?api-key=secret-123")).toBe("https://devnet.helius-rpc.com/?api-key=...");
    expect(redact("https://x.solana-devnet.quiknode.pro/abcdefghijklmnopqrstuvwxyz0123/")).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
  });
});

import { allowedRequirements } from "../src/x402";

describe("the x402 facilitator settles only Tredio's own payments", () => {
  const o = { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", payTo: "TREASURY", asset: "USDC", perMinute: 1 };
  test("the right scheme, network, recipient and asset pass; anything else is refused", () => {
    const ok = { scheme: "exact", network: o.network, payTo: "TREASURY", asset: "USDC" };
    expect(allowedRequirements(ok, o)).toBeNull();
    expect(allowedRequirements({ ...ok, payTo: "SOMEONE" }, o)).toContain("treasury");
    expect(allowedRequirements({ ...ok, asset: "OTHER" }, o)).toContain("USDC");
    expect(allowedRequirements({ ...ok, network: "solana:other" }, o)).toContain("settled here");
    expect(allowedRequirements(undefined, o)).toContain("missing");
  });
});
