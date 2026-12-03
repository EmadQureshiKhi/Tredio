// Solves sign-up sub-puzzles off the main thread: one message per sub-puzzle, answered with its nonce.
import { PuzzleHasher } from "@tredio/sdk/puzzle";

self.onmessage = (e: MessageEvent<{ salt: Uint8Array; account: Uint8Array; index: number; bits: number }>) => {
  const { salt, account, index, bits } = e.data;
  self.postMessage({ index, nonce: new PuzzleHasher(salt, account, index).solve(bits) });
};
