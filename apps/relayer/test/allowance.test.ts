import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from "@solana/kit";
import { allowanceOf, NO_STANDING, tredio, UNKNOWN_KEY_ALLOWANCE } from "@tredio/sdk";
import { type AllowanceSource, ApiAllowances } from "../src/allowance";
import { policyFor } from "../src/policy";
import { Sponsor, SponsorError } from "../src/sponsor";

const PROGRAM = "HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN" as Address;
const ACCOUNT = "Acct1111111111111111111111111111111111111111";
const limits = { perSignerPerHour: 1_000, perSignerPerDay: 1_000, lamportsPerSignerPerDay: 1e9, lamportsPerHour: 1e10, lamportsPerDay: 1e10, maxMicroLamportsPerCu: 100_000n };
const policy = policyFor({ tredio: PROGRAM });
const blockhash = { blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 1n };

const answer = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("account allowances", () => {
  test("a key maps to its account's allowance, read once a minute; every key of one account shares one bucket", async () => {
    let calls = 0;
    let t = 1_000_000;
    const standing = { activeDays: 4, volumeUsdc: 1_000, closedTrades: 3, ageDays: 5, label: 0 as const };
    const a = new ApiAllowances("http://api", (async () => {
      calls++;
      return answer({ account: ACCOUNT, standing })();
    }) as unknown as typeof fetch, () => t);
    const first = await a.of("KeyA");
    expect(first).toEqual({ bucket: `acct:${ACCOUNT}`, account: ACCOUNT, standing, allowance: allowanceOf(standing), source: "api" });
    expect((await a.of("KeyB")).bucket).toBe(`acct:${ACCOUNT}`);
    await Promise.all([a.of("KeyA"), a.of("KeyA")]);
    expect(calls).toBe(2);
    t += 61_000;
    await a.of("KeyA");
    expect(calls).toBe(3);
  });

  test("when the API does not answer: the last answer for an hour, else a new account's allowance under the key", async () => {
    let up = true;
    let t = 1_000_000;
    const standing = { activeDays: 10, volumeUsdc: 0, closedTrades: 0, ageDays: 10, label: 0 as const };
    const a = new ApiAllowances("http://api", (async () => {
      if (!up) throw new Error("connection refused");
      return answer({ account: ACCOUNT, standing })();
    }) as unknown as typeof fetch, () => t);
    await a.of("KeyA");
    up = false;
    t += 120_000;
    expect(await a.of("KeyA")).toMatchObject({ source: "cached", allowance: allowanceOf(standing) });
    t += 3_600_000;
    expect(await a.of("KeyA")).toEqual({ bucket: "key:KeyA", account: null, standing: NO_STANDING, allowance: allowanceOf(NO_STANDING), source: "default" });
    const bad = new ApiAllowances("http://api", answer({ account: ACCOUNT, standing: { activeDays: "lots" } }) as unknown as typeof fetch);
    expect((await bad.of("KeyC")).source).toBe("default");
    let asked = 0;
    let u = 1_000_000;
    const unknown = new ApiAllowances("http://api", (async () => {
      asked++;
      return answer({ account: null, standing: NO_STANDING })();
    }) as unknown as typeof fetch, () => u);
    expect(await unknown.of("KeyD")).toEqual({ bucket: "key:KeyD", account: null, standing: NO_STANDING, allowance: UNKNOWN_KEY_ALLOWANCE, source: "api" });
    // A key with no account is asked about again after 10 seconds, not a minute.
    u += 9_000;
    await unknown.of("KeyD");
    expect(asked).toBe(1);
    u += 2_000;
    await unknown.of("KeyD");
    expect(asked).toBe(2);
  });

  test("the sponsor counts two session keys of one account against that account's allowance", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const [k1, k2, stranger] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
    const tiny = { ...NO_STANDING };
    const source: AllowanceSource = {
      of: async (signer) => {
        const account = signer === stranger.address ? null : ACCOUNT;
        const allowance = { ...allowanceOf(tiny), perHour: 2, perDay: 2 };
        return { bucket: account ? `acct:${account}` : `key:${signer}`, account, standing: tiny, allowance, source: "api" };
      },
      ofAccount: async (account) => ({ bucket: `acct:${account}`, account, standing: tiny, allowance: { ...allowanceOf(tiny), perHour: 2, perDay: 2 }, source: "api" }),
    };
    const rpc = {
      getBalance: () => ({ send: async () => ({ value: 10_000_000_000n }) }),
      simulateTransaction: () => ({ send: async () => ({ value: { err: null, logs: [], accounts: [{ lamports: 10_000_000_000 }] } }) }),
      sendTransaction: () => ({ send: async () => "sig" }),
    } as never;
    const s = new Sponsor({ rpc, sponsor: sponsorKey, policy, limits, allowances: source });
    const signed = async (who: Awaited<ReturnType<typeof generateKeyPairSigner>>) => {
      const msg = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(sponsorKey.address, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions([{ programAddress: PROGRAM, accounts: [{ address: who.address, role: AccountRole.READONLY_SIGNER }], data: Uint8Array.from([...tredio.PLACE_DISCRIMINATOR, 1]) }], m),
      );
      return getBase64EncodedWireTransaction(await partiallySignTransaction([who.keyPair], compileTransaction(msg)));
    };
    await s.sponsor(await signed(k1));
    await s.sponsor(await signed(k2));
    const e = await s.sponsor(await signed(k2)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SponsorError);
    expect((e as SponsorError).status).toBe(429);
    expect((e as SponsorError).message).toContain("grows with every day you trade");
    // A key with no account yet has its own bucket.
    await s.sponsor(await signed(stranger));
    expect(await s.usage(k1.address)).toMatchObject({ account: ACCOUNT, lastDay: 2, limits: { perDay: 2 } });
    expect(await s.usage(stranger.address)).toMatchObject({ account: null, lastDay: 1 });
  });
});
