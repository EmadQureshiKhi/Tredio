import { sha256 } from "@noble/hashes/sha2.js";

/**
 * The sign-up puzzle: a short proof of work bound to the trading account a sign-up opens. The API
 * hands out a random salt with a number of sub-puzzles and the zero bits each needs; sub-puzzle `i`
 * is solved by a nonce `n` such that SHA-256(salt || account || i || n) starts with that many zero
 * bits, where the salt is 16 bytes, the account its 32 address bytes, `i` one byte and `n` four
 * bytes little-endian. The 53-byte message fits one SHA-256 block, so a try is one compression.
 * Several small sub-puzzles instead of one large one keep the solve time steady (the sum of many
 * draws varies far less than one) and give the app a progress count.
 */
export const PUZZLE_SALT_BYTES = 16;
export const PUZZLE_MESSAGE_BYTES = 53;
/** The most zero bits a sub-puzzle may ask for (the check reads the digest's first word). */
export const PUZZLE_MAX_BITS = 32;
/** The most sub-puzzles one challenge may hold (the index is one byte). */
export const PUZZLE_MAX_COUNT = 64;

/** The bytes sub-puzzle `index` hashes with `nonce`. */
export function puzzleMessage(salt: Uint8Array, account: Uint8Array, index: number, nonce: number): Uint8Array {
  checkShape(salt, account, index);
  const m = new Uint8Array(PUZZLE_MESSAGE_BYTES);
  m.set(salt, 0);
  m.set(account, 16);
  m[48] = index;
  new DataView(m.buffer).setUint32(49, nonce >>> 0, true);
  return m;
}

/** Leading zero bits of a digest. */
export function zeroBits(digest: Uint8Array): number {
  let n = 0;
  for (const byte of digest) {
    if (byte === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

/**
 * Whether `nonces` solve every sub-puzzle (one nonce per sub-puzzle, in order), checked with the
 * reference SHA-256 rather than the solver's own code.
 */
export function checkPuzzle(salt: Uint8Array, account: Uint8Array, bits: number, nonces: readonly number[]): boolean {
  if (!Number.isInteger(bits) || bits < 0 || bits > PUZZLE_MAX_BITS) return false;
  if (nonces.length === 0 || nonces.length > PUZZLE_MAX_COUNT) return false;
  return nonces.every((n, i) => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff && zeroBits(sha256(puzzleMessage(salt, account, i, n))) >= bits);
}

/**
 * One sub-puzzle's solver. It refers to nothing outside itself, so `puzzleWorkerSource` can make a
 * Web Worker from its source text with no bundler involved. The first 48 bytes never change, so
 * their twelve rounds run once and each try runs the other 52 rounds; `head(nonce)` is the digest's
 * first 32 bits, unsigned, and `solve` the first nonce from `from` (stepping by `step`, at most
 * `tries` of them) whose digest starts with `bits` zero bits, or null.
 */
export function puzzleSolver(salt: Uint8Array, account: Uint8Array, index: number): { head(nonce: number): number; solve(bits: number, from?: number, step?: number, tries?: number): number | null } {
  const K = Int32Array.from([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const IV0 = 0x6a09e667;
  const w = new Int32Array(64);
  const fixed = new Uint8Array(48);
  fixed.set(salt, 0);
  fixed.set(account, 16);
  const view = new DataView(fixed.buffer);
  for (let i = 0; i < 12; i++) w[i] = view.getInt32(i * 4, false);
  w[14] = 0;
  w[15] = 53 * 8;
  let a = IV0, b = 0xbb67ae85 | 0, c = 0x3c6ef372, d = 0xa54ff53a | 0, e = 0x510e527f, f = 0x9b05688c | 0, g = 0x1f83d9ab, h = 0x5be0cd19;
  for (let i = 0; i < 12; i++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  const mid = Int32Array.from([a, b, c, d, e, f, g, h]);
  function head(nonce: number): number {
    w[12] = (index << 24) | ((nonce & 0xff) << 16) | (((nonce >>> 8) & 0xff) << 8) | ((nonce >>> 16) & 0xff);
    w[13] = (((nonce >>> 24) & 0xff) << 24) | (0x80 << 16);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (s1 + w[i - 7]! + s0 + w[i - 16]!) | 0;
    }
    let a = mid[0]!, b = mid[1]!, c = mid[2]!, d = mid[3]!, e = mid[4]!, f = mid[5]!, g = mid[6]!, h = mid[7]!;
    for (let i = 12; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    return (a + IV0) >>> 0;
  }
  function solve(bits: number, from = 0, step = 1, tries = 2 ** 32): number | null {
    if (bits === 0) return from >>> 0;
    const shift = 32 - bits;
    let n = from >>> 0;
    for (let k = 0; k < tries; k++) {
      if (head(n) >>> shift === 0) return n;
      n = (n + step) >>> 0;
    }
    return null;
  }
  return { head, solve };
}

/** One sub-puzzle's hasher, with its inputs checked (see `puzzleSolver`). */
export class PuzzleHasher {
  private readonly s: ReturnType<typeof puzzleSolver>;

  constructor(salt: Uint8Array, account: Uint8Array, index: number) {
    checkShape(salt, account, index);
    this.s = puzzleSolver(salt, account, index);
  }

  /** The first 32 bits of the digest for `nonce`, unsigned. */
  head(nonce: number): number {
    return this.s.head(nonce);
  }

  /** The first nonce from `from` (stepping by `step`, at most `tries` of them) whose digest starts with `bits` zero bits, or null. */
  solve(bits: number, from = 0, step = 1, tries = 2 ** 32): number | null {
    if (!Number.isInteger(bits) || bits < 0 || bits > PUZZLE_MAX_BITS) throw new RangeError("bits must be 0 to 32");
    return this.s.solve(bits, from, step, tries);
  }
}

/**
 * A Web Worker's whole source: each message `{ salt, account, index, bits }` is answered with
 * `{ index, nonce }`. The app starts it from a blob URL, so it runs the same in development, in a
 * production bundle and in tests.
 */
export function puzzleWorkerSource(): string {
  return `"use strict";\nconst puzzleSolver = ${puzzleSolver.toString()};\nself.onmessage = (e) => { const d = e.data; self.postMessage({ index: d.index, nonce: puzzleSolver(d.salt, d.account, d.index).solve(d.bits) }); };\n`;
}

/** Solves every sub-puzzle in this thread (tests, scripts and the app's fallback without workers). */
export function solvePuzzle(salt: Uint8Array, account: Uint8Array, bits: number, count: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const n = new PuzzleHasher(salt, account, i).solve(bits);
    if (n === null) throw new Error("no nonce solves this sub-puzzle");
    out.push(n);
  }
  return out;
}

function checkShape(salt: Uint8Array, account: Uint8Array, index: number) {
  if (salt.length !== PUZZLE_SALT_BYTES) throw new RangeError("a puzzle salt is 16 bytes");
  if (account.length !== 32) throw new RangeError("an account is 32 bytes");
  if (!Number.isInteger(index) || index < 0 || index >= PUZZLE_MAX_COUNT) throw new RangeError("a sub-puzzle index is 0 to 63");
}
