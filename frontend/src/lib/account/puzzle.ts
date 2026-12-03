import { getAddressEncoder } from "@solana/kit";
import { PuzzleHasher } from "@tredio/sdk/puzzle";
import { activation } from "@/lib/api";
import { ApiError } from "@/lib/api/client";
import type { ActivationTicket } from "./owner";

/** A sign-up puzzle as the API hands it out (backend/src/activation/puzzle.ts). */
export interface PuzzleChallenge {
  challenge: string;
  account: string;
  salt: string;
  bits: number;
  count: number;
  expiresAt: number;
}

/** How long the puzzle runs before the account sheet mentions it. */
const SHOW_AFTER_MS = 1_000;

const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

/**
 * Solves a sign-up puzzle: its sub-puzzles go to a few Web Workers (one core is left for the page),
 * each taking the next one as it finishes, and `onProgress` hears the share solved. Without
 * workers (scripts, tests) it solves on this thread, yielding between sub-puzzles.
 */
export async function solvePuzzle(c: PuzzleChallenge, onProgress?: (share: number) => void, signal?: AbortSignal): Promise<number[]> {
  const salt = hexBytes(c.salt);
  const account = Uint8Array.from(getAddressEncoder().encode(c.account as never));
  const nonces = new Array<number>(c.count);
  let solved = 0;
  const done = (index: number, nonce: number | null) => {
    if (nonce === null) throw new Error("This sign-up check has no answer; try again.");
    nonces[index] = nonce;
    onProgress?.(++solved / c.count);
  };
  if (signal?.aborted) throw signal.reason;
  const cores = typeof navigator !== "undefined" ? (navigator.hardwareConcurrency ?? 4) : 1;
  const size = Math.min(c.count, 8, Math.max(1, cores - 1));
  if (typeof Worker === "undefined") {
    for (let i = 0; i < c.count; i++) {
      if (signal?.aborted) throw signal.reason;
      done(i, new PuzzleHasher(salt, account, i).solve(c.bits));
      await new Promise((r) => setTimeout(r, 0));
    }
    return nonces;
  }
  const workers = Array.from({ length: size }, () => new Worker(new URL("./puzzle.worker.ts", import.meta.url), { type: "module" }));
  try {
    await new Promise<void>((resolve, reject) => {
      let next = 0;
      const stop = () => reject(signal?.reason ?? new Error("cancelled"));
      signal?.addEventListener("abort", stop, { once: true });
      const give = (w: Worker) => {
        if (next < c.count) w.postMessage({ salt, account, index: next++, bits: c.bits });
      };
      for (const w of workers) {
        w.onmessage = (e: MessageEvent<{ index: number; nonce: number | null }>) => {
          try {
            done(e.data.index, e.data.nonce);
          } catch (err) {
            reject(err);
            return;
          }
          if (solved === c.count) resolve();
          else give(w);
        };
        w.onerror = (e) => reject(new Error(e.message || "the sign-up check stopped"));
        give(w);
      }
    });
    return nonces;
  } finally {
    for (const w of workers) w.terminate();
  }
}

/**
 * The activation ticket for a new account's `owner`, through the sign-up puzzle: asks for a
 * challenge, solves it and sends the answer with the ticket request. When the API answers 428
 * (sign-ups from this network picked up while solving), it solves the fresh challenge it sent,
 * once more. Null when the API issues no tickets (the owner pays the rent itself).
 */
export async function solvedTicket(owner: { wallet: string } | { passkey: string }, onProgress?: (share: number) => void, signal?: AbortSignal): Promise<ActivationTicket | null> {
  let challenge = await activation.challenge(owner);
  // Progress is worth showing only on a device slow enough to notice: after the first second.
  const start = Date.now();
  const report = (share: number) => {
    if (Date.now() - start >= SHOW_AFTER_MS) onProgress?.(share);
  };
  for (let attempt = 0; ; attempt++) {
    const puzzle = challenge ? { challenge: challenge.challenge, nonces: await solvePuzzle(challenge, report, signal) } : undefined;
    try {
      return await activation.ticket(owner, puzzle);
    } catch (e) {
      const fresh = e instanceof ApiError && e.status === 428 ? ((e.body as { challenge?: PuzzleChallenge } | null)?.challenge ?? null) : null;
      if (!fresh || attempt >= 1) throw e;
      challenge = fresh;
    }
  }
}
