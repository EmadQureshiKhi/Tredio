import { describe, expect, test } from "bun:test";
import { getAddressEncoder } from "@solana/kit";
import { checkPuzzle } from "@tredio/sdk/puzzle";
import { solvePuzzle } from "../src/lib/account/puzzle";

describe("sign-up puzzle in the app", () => {
  const c = { challenge: "x.y", account: "4CiBrNMaUFF6TGRGFRq9R3wZY9DTV378vxyHRVa5S6Sj", salt: "00112233445566778899aabbccddeeff", bits: 8, count: 6, expiresAt: 0 };
  const accepted = (nonces: number[]) => checkPuzzle(Buffer.from(c.salt, "hex"), Uint8Array.from(getAddressEncoder().encode(c.account as never)), c.bits, nonces);

  test("workers solve every sub-puzzle, progress counts up, and the API's check accepts the answer", async () => {
    const seen: number[] = [];
    const nonces = await solvePuzzle(c, (s) => seen.push(s));
    expect(seen).toEqual([1, 2, 3, 4, 5, 6].map((n) => n / 6));
    expect(accepted(nonces)).toBe(true);
  });

  test("without workers (scripts) it solves on this thread", async () => {
    const saved = globalThis.Worker;
    try {
      (globalThis as { Worker?: unknown }).Worker = undefined;
      expect(accepted(await solvePuzzle(c))).toBe(true);
    } finally {
      globalThis.Worker = saved;
    }
  });

  test("workers that fail to start fall back to this thread", async () => {
    const saved = globalThis.Worker;
    try {
      globalThis.Worker = class {
        constructor() {
          throw new Error("workers are blocked here");
        }
      } as unknown as typeof Worker;
      const seen: number[] = [];
      expect(accepted(await solvePuzzle(c, (s) => seen.push(s)))).toBe(true);
      expect(seen.at(-1)).toBe(1);
    } finally {
      globalThis.Worker = saved;
    }
  });

  test("an aborted solve stops", async () => {
    const stop = new AbortController();
    stop.abort(new Error("closed"));
    await expect(solvePuzzle(c, undefined, stop.signal)).rejects.toThrow("closed");
  });
});
