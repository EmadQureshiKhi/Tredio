import { type Bytes, own, utf8 } from "@/lib/solana/encoding";

/**
 * What this device keeps between visits, in IndexedDB:
 *
 * - The account and its session: who owns the account (a wallet or a passkey), and the session key
 *   as a WebCrypto Ed25519 key pair whose private half is non-extractable. Script on this origin
 *   can sign with it without a prompt, but cannot read the key out; the chain caps what it may do.
 * - The private-data keys (caller identity seed and vault key), wrapped under a non-extractable key.
 *
 * Losing this store (cleared storage, a new device) costs one wallet or passkey prompt and nothing
 * else: the wallet or the passkey is the account.
 */

const DB = "tredio-solana-account";
const VERSION = 1;
const SESSION = "session";
const PRIVATE = "private";

export type Owner = { kind: "wallet"; wallet: string; walletName: string } | { kind: "passkey"; passkey: string; credentialId: string };

export interface StoredSession {
  /** The trading account (PDA). */
  account: string;
  owner: Owner;
  /** The session key's address. */
  sessionKey: string;
  /** Unix seconds; the chain is the authority, this is what was granted. */
  expires: number;
  /** USDC (raw) the session may move out per UTC day. */
  dailyCap: string;
  allowed: number;
}

interface SessionRecord {
  meta: StoredSession;
  keyPair: CryptoKeyPair;
}

interface PrivateRecord {
  wrappingKey: CryptoKey;
  iv: Bytes;
  ciphertext: ArrayBuffer;
  vaultKey: CryptoKey;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      for (const s of [SESSION, PRIVATE]) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const r = fn(db.transaction(store, mode).objectStore(store));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  } finally {
    db.close();
  }
}

export async function saveSession(meta: StoredSession, keyPair: CryptoKeyPair): Promise<void> {
  await run(SESSION, "readwrite", (s) => s.put({ meta, keyPair } satisfies SessionRecord, "current"));
}

/** The stored account and session (the key pair included), or null. */
export async function loadSession(): Promise<{ meta: StoredSession; keyPair: CryptoKeyPair } | null> {
  try {
    const r = (await run(SESSION, "readonly", (s) => s.get("current"))) as SessionRecord | undefined;
    return r?.meta && r.keyPair?.privateKey ? r : null;
  } catch {
    return null;
  }
}

export async function clearSession(): Promise<void> {
  await run(SESSION, "readwrite", (s) => s.delete("current")).catch(() => undefined);
}

async function hkdf(ikm: Uint8Array, info: string, length = 32): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", own(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8(info) }, key, length * 8));
}

/** Bound into the ciphertext, so a record cannot be swapped for another account's. */
const aad = (label: string, account: string) => utf8(`tredio/${label}/${account}`);

export interface PrivateKeys {
  /** Seed of the caller identity's ed25519 key. */
  identitySeed: Bytes;
  /** AES-GCM key that seals vault items; non-extractable. */
  vaultKey: CryptoKey;
}

/** The private-data keys from a secret only the owner can reproduce (a passkey's PRF output, or a wallet's signature). */
export async function derivePrivateKeys(secret: Uint8Array): Promise<PrivateKeys> {
  const identitySeed = await hkdf(secret, "tredio/caller-identity/v1");
  const vaultKey = await crypto.subtle.importKey("raw", await hkdf(secret, "tredio/vault/v1"), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  return { identitySeed, vaultKey };
}

export async function savePrivateKeys(account: string, keys: PrivateKeys): Promise<void> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad("private", account) }, key, keys.identitySeed);
  await run(PRIVATE, "readwrite", (s) => s.put({ wrappingKey: key, iv, ciphertext, vaultKey: keys.vaultKey } satisfies PrivateRecord, account));
}

export async function loadPrivateKeys(account: string): Promise<PrivateKeys | null> {
  try {
    const r = (await run(PRIVATE, "readonly", (s) => s.get(account))) as PrivateRecord | undefined;
    if (!r) return null;
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: r.iv, additionalData: aad("private", account) }, r.wrappingKey, r.ciphertext));
    return { identitySeed: own(plain), vaultKey: r.vaultKey };
  } catch {
    return null;
  }
}

export async function clearPrivateKeys(): Promise<void> {
  await run(PRIVATE, "readwrite", (s) => s.clear()).catch(() => undefined);
}

/**
 * Passkeys this device has seen and the public key each one is (public facts, in localStorage), so
 * signing in here again needs no key recovery.
 */
const KNOWN = "tredio.passkeys";

function readKnown(): Record<string, string> {
  try {
    return (JSON.parse(localStorage.getItem(KNOWN) ?? "{}") as Record<string, string>) ?? {};
  } catch {
    return {};
  }
}

/** The passkey (hex) a credential id is, if this device has seen it. */
export const knownPasskey = (credentialId: string): string | null => readKnown()[credentialId] ?? null;

export function rememberPasskey(credentialId: string, passkeyHex: string) {
  try {
    localStorage.setItem(KNOWN, JSON.stringify({ ...readKnown(), [credentialId]: passkeyHex }));
  } catch {
    // Storage blocked: the next sign-in recovers the key from the passkey's signature.
  }
}
