import { describe, expect, test } from "bun:test";
import { type Address, getAddressEncoder } from "@solana/kit";
import { pdas, solvePuzzle } from "@tredio/sdk";
import { SignupPuzzle } from "../src/activation/puzzle";

const NOW = 1_794_000_000;
const SEED = new Uint8Array(32).fill(7);
const settings = { mode: "required" as const, bits: 6, count: 4, maxExtraBits: 3 };
const account = await pdas.walletAccount("4CiBrNMaUFF6TGRGFRq9R3wZY9DTV378vxyHRVa5S6Sj" as Address);
const other = await pdas.walletAccount("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address);
const solve = (c: { salt: string; bits: number; count: number; account: string }) => solvePuzzle(Buffer.from(c.salt, "hex"), Uint8Array.from(getAddressEncoder().encode(c.account as never)), c.bits, c.count);

describe("sign-up puzzle challenges", () => {
  test("a solved challenge proves its bits for its own account only", () => {
    const p = new SignupPuzzle(SEED, settings, () => NOW * 1000);
    const c = p.issue(account, 7);
    expect(c).toMatchObject({ account, bits: 7, count: 4, expiresAt: NOW + 600 });
    const nonces = solve(c);
    expect(p.verify({ challenge: c.challenge, nonces }, account)).toEqual({ bits: 7 });
    expect(p.verify({ challenge: c.challenge, nonces }, other)).toEqual({ error: "this puzzle was for another account" });
    expect(p.verify({ challenge: c.challenge, nonces: nonces.slice(1) }, account)).toEqual({ error: "the sign-up puzzle is not finished" });
    expect(p.verify({ challenge: c.challenge, nonces: nonces.map((n) => n + 1) }, account)).toMatchObject({ error: expect.stringMatching(/wrong|not finished/) });
  });

  test("terms cannot be edited, signed by another backend or used after they expire", () => {
    const p = new SignupPuzzle(SEED, settings, () => NOW * 1000);
    const c = p.issue(account, 6);
    const nonces = solve(c);
    const [body, mac] = c.challenge.split(".");
    const easier = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), bits: 0 })).toString("base64url");
    expect(p.verify({ challenge: `${easier}.${mac}`, nonces }, account)).toEqual({ error: "not a sign-up puzzle from Tredio" });
    expect(new SignupPuzzle(new Uint8Array(32).fill(8), settings, () => NOW * 1000).verify({ challenge: c.challenge, nonces }, account)).toEqual({ error: "not a sign-up puzzle from Tredio" });
    expect(new SignupPuzzle(SEED, settings, () => (NOW + 601) * 1000).verify({ challenge: c.challenge, nonces }, account)).toEqual({ error: "the sign-up puzzle expired" });
    expect(p.verify({ challenge: "nonsense", nonces }, account)).toEqual({ error: "not a sign-up puzzle" });
  });

  test("the work doubles with each account a network opened this hour after its first three, and in a busy hour, up to a ceiling", () => {
    const p = new SignupPuzzle(SEED, settings);
    expect([0, 1, 2, 3, 4, 5, 9].map((n) => p.bitsFor(n, false))).toEqual([6, 6, 6, 7, 8, 9, 9]);
    expect(p.bitsFor(0, true)).toBe(7);
    expect(() => new SignupPuzzle(SEED, { ...settings, bits: 30, maxExtraBits: 5 })).toThrow(/bits/);
  });
});
