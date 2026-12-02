import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { Page } from "@playwright/test";

/**
 * The admin wallet the tests sign as: the keypair file at ADMIN_E2E_KEYPAIR (a Solana keypair's
 * 64-byte JSON array), else a test key kept at ~/.config/tredio-solana/devnet/admin-e2e.json and
 * made on first use. The backend under test lists its address in ADMIN_WALLETS
 * (`bun e2e/support/admin-address.ts` prints it). The key stays in the test process and is never printed.
 */

export interface AdminKey {
  address: string;
  seed: Uint8Array;
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const base58 = (bytes: Uint8Array) => {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
};

const keyOf = (seed: Uint8Array): AdminKey => ({ seed, address: base58(ed25519.getPublicKey(seed)) });

export function adminKey(): AdminKey {
  const file = process.env.ADMIN_E2E_KEYPAIR ?? path.join(homedir(), ".config/tredio-solana/devnet/admin-e2e.json");
  if (!existsSync(file)) {
    mkdirSync(path.dirname(file), { recursive: true });
    const seed = ed25519.utils.randomSecretKey();
    writeFileSync(file, JSON.stringify([...seed, ...ed25519.getPublicKey(seed)]), { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  const bytes = Uint8Array.from(JSON.parse(readFileSync(file, "utf8")) as number[]);
  if (bytes.length !== 64) throw new Error(`${file} is not a Solana keypair file.`);
  return keyOf(bytes.slice(0, 32));
}

/** A fresh key no backend lists as an admin. */
export function strangerKey(): AdminKey {
  return keyOf(ed25519.utils.randomSecretKey());
}

/** What `solana:signMessage` returns: an Ed25519 signature over the message's bytes, base64. */
export function signMessage(key: AdminKey, message: string): string {
  return Buffer.from(ed25519.sign(new TextEncoder().encode(message), key.seed)).toString("base64");
}

/**
 * Registers "E2E Wallet" on the page through the Wallet Standard (both registration paths), with
 * `standard:connect` and `solana:signMessage` signed in the test process by `key`.
 */
export async function installTestWallet(page: Page, key: AdminKey): Promise<void> {
  await page.exposeFunction("__e2eSignMessage", (message: number[]) => Array.from(ed25519.sign(Uint8Array.from(message), key.seed)));
  await page.addInitScript(
    ({ address, publicKey }) => {
      const chains = ["solana:devnet"] as const;
      const account = { address, publicKey: new Uint8Array(publicKey), chains, features: ["solana:signMessage"] };
      const icon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI+PHJlY3Qgd2lkdGg9IjMyIiBoZWlnaHQ9IjMyIiByeD0iOCIgZmlsbD0iIzRhNWNmZiIvPjwvc3ZnPg==";
      const w = window as unknown as { __e2eSignMessage: (b: number[]) => Promise<number[]> };
      const wallet = {
        version: "1.0.0",
        name: "E2E Wallet",
        icon,
        chains,
        accounts: [] as (typeof account)[],
        features: {
          "standard:connect": {
            version: "1.0.0",
            connect: async () => {
              wallet.accounts = [account];
              return { accounts: wallet.accounts };
            },
          },
          "standard:disconnect": {
            version: "1.0.0",
            disconnect: async () => {
              wallet.accounts = [];
            },
          },
          "standard:events": { version: "1.0.0", on: () => () => undefined },
          "solana:signMessage": {
            version: "1.0.0",
            signMessage: async (...inputs: Array<{ message: Uint8Array }>) => Promise.all(inputs.map(async (i) => ({ signedMessage: i.message, signature: new Uint8Array(await w.__e2eSignMessage(Array.from(i.message))) }))),
          },
        },
      };
      const register = (api: { register: (w: unknown) => unknown }) => api.register(wallet);
      window.addEventListener("wallet-standard:app-ready", (e) => register((e as CustomEvent).detail));
      window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
    },
    { address: key.address, publicKey: Array.from(ed25519.getPublicKey(key.seed)) },
  );
}
