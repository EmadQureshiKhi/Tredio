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

const K = Int32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const IV = Int32Array.from([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);

/**
 * One sub-puzzle's hasher: the first 48 bytes never change, so their twelve rounds run once and
 * each try runs the other 52 rounds. `head(nonce)` is the digest's first 32 bits.
 */
export class PuzzleHasher {
  private readonly w = new Int32Array(64);
  private readonly mid = new Int32Array(8);

  constructor(
    salt: Uint8Array,
    account: Uint8Array,
    private readonly index: number,
  ) {
    checkShape(salt, account, index);
    const fixed = new Uint8Array(48);
    fixed.set(salt, 0);
    fixed.set(account, 16);
    const view = new DataView(fixed.buffer);
    for (let i = 0; i < 12; i++) this.w[i] = view.getInt32(i * 4, false);
    this.w[14] = 0;
    this.w[15] = PUZZLE_MESSAGE_BYTES * 8;
    let a = IV[0]!, b = IV[1]!, c = IV[2]!, d = IV[3]!, e = IV[4]!, f = IV[5]!, g = IV[6]!, h = IV[7]!;
    for (let i = 0; i < 12; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i]! + this.w[i]!) | 0;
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
    this.mid.set([a, b, c, d, e, f, g, h]);
  }

  /** The first 32 bits of the digest for `nonce`, unsigned. */
  head(nonce: number): number {
    const w = this.w;
    w[12] = (this.index << 24) | ((nonce & 0xff) << 16) | (((nonce >>> 8) & 0xff) << 8) | ((nonce >>> 16) & 0xff);
    w[13] = (((nonce >>> 24) & 0xff) << 24) | (0x80 << 16);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (s1 + w[i - 7]! + s0 + w[i - 16]!) | 0;
    }
    const m = this.mid;
    let a = m[0]!, b = m[1]!, c = m[2]!, d = m[3]!, e = m[4]!, f = m[5]!, g = m[6]!, h = m[7]!;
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
    return (a + IV[0]!) >>> 0;
  }

  /**
   * The first nonce from `from` (stepping by `step`, at most `tries` of them) whose digest starts
   * with `bits` zero bits, or null when none of those does.
   */
  solve(bits: number, from = 0, step = 1, tries = 2 ** 32): number | null {
    if (!Number.isInteger(bits) || bits < 0 || bits > PUZZLE_MAX_BITS) throw new RangeError("bits must be 0 to 32");
    if (bits === 0) return from >>> 0;
    const shift = 32 - bits;
    let n = from >>> 0;
    for (let k = 0; k < tries; k++) {
      if (this.head(n) >>> shift === 0) return n;
      n = (n + step) >>> 0;
    }
    return null;
  }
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
