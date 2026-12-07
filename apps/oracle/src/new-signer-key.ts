// Makes a signer host's keypair on the host itself (Solana's keypair file format: the 32-byte seed,
// then the 32-byte public key), readable only by its owner, and prints its address. It never
// overwrites a key: losing one means asking for the set to change.
//
//   bun apps/oracle/src/new-signer-key.ts deploy/signer/keys/oracle-signer.json
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { getAddressDecoder } from "@solana/kit";

const path = process.argv[2];
if (!path) {
  console.log("usage: bun apps/oracle/src/new-signer-key.ts <keypair file>");
  process.exit(2);
}
if (existsSync(path)) {
  console.log(`${path} exists; this script never overwrites a key`);
  process.exit(1);
}
const seed = ed25519.utils.randomSecretKey();
const pub = ed25519.getPublicKey(seed);
mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
writeFileSync(path, JSON.stringify([...seed, ...pub]), { mode: 0o600, flag: "wx" });
console.log(`signer address: ${getAddressDecoder().decode(pub)}`);
console.log(`keypair file: ${path} (keep it on this host; never send it to anyone)`);
