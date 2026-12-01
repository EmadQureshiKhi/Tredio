// Solana keypair files (the 64-byte JSON array `solana-keygen` writes), read and written with
// owner-only permissions. Secret bytes are never logged.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";

export async function loadKeypair(path: string): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]));
}

/** The 32-byte Ed25519 seed of a keypair file (for signing raw messages). */
export function seedOf(path: string): Uint8Array {
  return Uint8Array.from((JSON.parse(readFileSync(path, "utf8")) as number[]).slice(0, 32));
}

/** Loads `path`, creating a new keypair file there first if it does not exist. */
export async function loadOrCreateKeypair(path: string): Promise<KeyPairSigner> {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const seed = ed25519.utils.randomSecretKey();
    const bytes = [...seed, ...ed25519.getPublicKey(seed)];
    writeFileSync(path, JSON.stringify(bytes), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return loadKeypair(path);
}
