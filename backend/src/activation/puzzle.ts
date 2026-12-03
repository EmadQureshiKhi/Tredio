import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getAddressEncoder } from "@solana/kit";
import { checkPuzzle, PUZZLE_MAX_BITS, PUZZLE_MAX_COUNT } from "@tredio/sdk";

/**
 * The sign-up puzzle's challenges: a short proof of work, bound to the account a sign-up opens,
 * that the API asks for before it signs an activation ticket (the SDK's `puzzle.ts` has the work).
 * A challenge is stateless: its terms (account, salt, bits, count, expiry) travel signed with an
 * HMAC key derived from the ticket key, so a restart or a second backend checks it the same way.
 * A solution needs no store of its own: it is bound to one account, and a ticket per account is
 * issued once (asking again only renews it), so solving once never opens two accounts.
 *
 * The work rises with what a network has opened lately: each account after the first three in an
 * hour doubles it, and so does a busy hour for everyone, up to `maxExtraBits` doublings (8 times
 * the work by default). A person on a phone waits about a second, mostly while the passkey prompt
 * is up; a script opening account after account from one network waits longer each time, then
 * meets the sign-up caps. Proof of work slows such a script down; it does not stop one with
 * servers to spare, which is why fake accounts also earn little (the sponsor's allowance and the
 * rankings follow real use).
 */

/** Accounts a network opens in an hour at the base work; each one after them doubles it. */
export const FREE_PER_HOUR = 3;

/** How long a challenge stands: enough for a slow phone and a wallet prompt. */
export const PUZZLE_TTL_SEC = 600;

export type PuzzleMode = "required" | "optional" | "off";

export interface PuzzleSettings {
  /** required: no ticket without a solution; optional: a solution is checked when sent; off: none is asked for. */
  mode: PuzzleMode;
  /** Zero bits each sub-puzzle needs at the least. */
  bits: number;
  /** Sub-puzzles per challenge. */
  count: number;
  /** The most doublings of the work for a busy network. */
  maxExtraBits: number;
}

export interface PuzzleChallenge {
  /** The signed terms, sent back with the solution. */
  challenge: string;
  account: string;
  /** 16 random bytes, hex. */
  salt: string;
  bits: number;
  count: number;
  expiresAt: number;
}

/** A solution as the ticket route takes it. */
export interface PuzzleSolution {
  challenge: string;
  nonces: number[];
}

interface Terms {
  v: 1;
  account: string;
  salt: string;
  bits: number;
  count: number;
  exp: number;
}

const b64url = (b: Buffer) => b.toString("base64url");

export class SignupPuzzle {
  private readonly key: Buffer;

  constructor(
    ticketSeed: Uint8Array,
    readonly settings: PuzzleSettings,
    private readonly now: () => number = Date.now,
  ) {
    if (settings.bits < 0 || settings.bits + settings.maxExtraBits > PUZZLE_MAX_BITS) throw new Error("puzzle bits out of range");
    if (settings.count < 1 || settings.count > PUZZLE_MAX_COUNT) throw new Error("puzzle count out of range");
    this.key = createHmac("sha256", Buffer.from(ticketSeed)).update("tredio/signup-puzzle/v1").digest();
  }

  get enabled(): boolean {
    return this.settings.mode !== "off";
  }

  /** Zero bits per sub-puzzle for a network that opened `recent` accounts in the last hour, `busy` when everyone together opened many. */
  bitsFor(recent: number, busy: boolean): number {
    const extra = Math.max(0, recent - FREE_PER_HOUR + 1) + (busy ? 1 : 0);
    return this.settings.bits + Math.min(this.settings.maxExtraBits, extra);
  }

  issue(account: string, bits: number): PuzzleChallenge {
    const terms: Terms = { v: 1, account, salt: randomBytes(16).toString("hex"), bits, count: this.settings.count, exp: Math.floor(this.now() / 1000) + PUZZLE_TTL_SEC };
    const body = b64url(Buffer.from(JSON.stringify(terms)));
    return { challenge: `${body}.${this.mac(body)}`, account, salt: terms.salt, bits, count: terms.count, expiresAt: terms.exp };
  }

  /** The bits a solution for `account` proved, or why it proves nothing. */
  verify(solution: PuzzleSolution, account: string): { bits: number } | { error: string } {
    const [body, mac] = solution.challenge.split(".");
    if (!body || !mac || solution.challenge.split(".").length !== 2) return { error: "not a sign-up puzzle" };
    const want = Buffer.from(this.mac(body));
    const got = Buffer.from(mac);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return { error: "not a sign-up puzzle from Tredio" };
    let t: Terms;
    try {
      t = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Terms;
    } catch {
      return { error: "not a sign-up puzzle" };
    }
    if (t.v !== 1) return { error: "not a sign-up puzzle" };
    if (t.account !== account) return { error: "this puzzle was for another account" };
    if (t.exp < Math.floor(this.now() / 1000)) return { error: "the sign-up puzzle expired" };
    if (solution.nonces.length !== t.count) return { error: "the sign-up puzzle is not finished" };
    const accountBytes = Uint8Array.from(getAddressEncoder().encode(account as never));
    if (!checkPuzzle(Buffer.from(t.salt, "hex"), accountBytes, t.bits, solution.nonces)) return { error: "the sign-up puzzle's answer is wrong" };
    return { bits: t.bits };
  }

  private mac(body: string): string {
    return b64url(createHmac("sha256", this.key).update(body).digest());
  }
}
