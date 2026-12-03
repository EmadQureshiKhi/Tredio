import { describe, expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { checkPuzzle, PuzzleHasher, puzzleMessage, puzzleWorkerSource, solvePuzzle, zeroBits } from "../src/puzzle";

const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 131 + seed * 17 + 7) & 0xff);

describe("sign-up puzzle", () => {
  test("the one-block hasher matches the reference SHA-256 for every index and many nonces", () => {
    for (let s = 0; s < 4; s++) {
      const salt = bytes(16, s);
      const account = bytes(32, s + 9);
      for (const index of [0, 1, 7, 63]) {
        const h = new PuzzleHasher(salt, account, index);
        for (const nonce of [0, 1, 255, 256, 65_535, 0x01020304, 0x7fffffff, 0x80000000, 0xffffffff, 123_456_789]) {
          const ref = sha256(puzzleMessage(salt, account, index, nonce));
          expect(h.head(nonce)).toBe(new DataView(ref.buffer).getUint32(0, false));
        }
      }
    }
  });

  test("solutions verify with the reference hash, and a wrong account, salt, order or bit count does not", () => {
    const salt = bytes(16, 3);
    const account = bytes(32, 5);
    const nonces = solvePuzzle(salt, account, 10, 4);
    expect(checkPuzzle(salt, account, 10, nonces)).toBe(true);
    expect(checkPuzzle(salt, account, 9, nonces)).toBe(true);
    for (const [i, n] of nonces.entries()) expect(zeroBits(sha256(puzzleMessage(salt, account, i, n)))).toBeGreaterThanOrEqual(10);
    expect(checkPuzzle(salt, bytes(32, 6), 10, nonces)).toBe(false);
    expect(checkPuzzle(bytes(16, 4), account, 10, nonces)).toBe(false);
    expect(checkPuzzle(salt, account, 10, [...nonces].reverse())).toBe(false);
    expect(checkPuzzle(salt, account, 30, nonces)).toBe(false);
    expect(checkPuzzle(salt, account, 10, [])).toBe(false);
    expect(checkPuzzle(salt, account, 10, [-1, 1.5, 2 ** 32, 0])).toBe(false);
  });

  test("zero bits count across byte boundaries", () => {
    expect(zeroBits(Uint8Array.from([0x80]))).toBe(0);
    expect(zeroBits(Uint8Array.from([0x01]))).toBe(7);
    expect(zeroBits(Uint8Array.from([0, 0x40]))).toBe(9);
    expect(zeroBits(new Uint8Array(4))).toBe(32);
  });

  test("a stepped search finds the same first solution as a plain one", () => {
    const h = new PuzzleHasher(bytes(16, 1), bytes(32, 2), 0);
    const first = h.solve(12)!;
    const a = h.solve(12, 0, 2);
    const b = h.solve(12, 1, 2);
    expect(Math.min(a!, b!)).toBe(first);
    expect(h.solve(32, 0, 1, 1000)).toBeNull();
  });
});

describe("the puzzle's worker source", () => {
  test("runs on its own (it refers to nothing outside itself) and answers like the solver here", () => {
    const sent: Array<{ index: number; nonce: number | null }> = [];
    const self: { onmessage?: (e: { data: unknown }) => void; postMessage: (m: { index: number; nonce: number | null }) => void } = { postMessage: (m) => sent.push(m) };
    new Function("self", puzzleWorkerSource())(self);
    const salt = bytes(16, 8);
    const account = bytes(32, 9);
    self.onmessage!({ data: { salt, account, index: 3, bits: 11 } });
    expect(sent).toEqual([{ index: 3, nonce: new PuzzleHasher(salt, account, 3).solve(11) }]);
  });
});
