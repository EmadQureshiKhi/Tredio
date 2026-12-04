// The enclave's TLS certificate, from Secret Manager instead of Let's Encrypt. The enclave has no disk,
// so a Caddy that asks Let's Encrypt asks again at every boot, and Let's Encrypt issues at most five
// certificates a week for one hostname. With TLS_SECRET set (baked into the image, like
// LUNARCRUSH_SECRET: the image's environment is public, so it names the secret and never holds it),
// start.sh runs this before Caddy: it reads the secret through the image's attestation
// (enclave-secret.ts, the same workload identity provider), checks it, and writes the certificate
// chain and the key to memory-backed storage (TLS_DIR, /dev/shm/tredio-tls by default, mode 600),
// where Caddyfile.origin points Caddy. A read that fails is retried on a doubling backoff and logged;
// it never falls back to Let's Encrypt. Without TLS_SECRET, start.sh keeps the Let's Encrypt Caddyfile.
//
// The secret's format: one PEM text holding the certificate chain (the server certificate first,
// then any intermediates) and the private key (PKCS #8 `PRIVATE KEY`, or `EC PRIVATE KEY` or
// `RSA PRIVATE KEY`), in either order. For a Cloudflare Origin CA certificate:
//   cat origin-cert.pem origin-key.pem | gcloud secrets versions add tredio-enclave-tls --data-file=-
import { X509Certificate, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { enclaveSecret } from "./enclave-secret";
import { writeAtomic } from "./signer-state";

export const DEFAULT_TLS_DIR = "/dev/shm/tredio-tls";

export interface TlsBundle {
  /** The chain, server certificate first, as PEM. */
  cert: string;
  key: string;
  subject: string;
  notAfter: string;
}

const BLOCK = /-----BEGIN ([A-Z ]+)-----\r?\n[\s\S]*?\r?\n-----END \1-----/g;

/**
 * The chain and the key from a secret's PEM text, after checking that the key belongs to the first
 * certificate, that it has not expired, and that it covers `host` when one is given. Throws with why
 * not; the message never carries the key.
 */
export function parseTlsBundle(text: string, host?: string, nowMs = Date.now()): TlsBundle {
  const certs: string[] = [];
  const keys: string[] = [];
  for (const m of text.matchAll(BLOCK)) {
    if (m[1] === "CERTIFICATE") certs.push(m[0]);
    else if (/^(|EC |RSA )PRIVATE KEY$/.test(m[1]!)) keys.push(m[0]);
  }
  if (certs.length === 0) throw new Error("the TLS secret holds no certificate");
  if (keys.length !== 1) throw new Error(`the TLS secret must hold exactly one private key (found ${keys.length})`);
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(certs[0]!);
  } catch {
    throw new Error("the TLS secret's first certificate cannot be read");
  }
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey(keys[0]!);
  } catch {
    throw new Error("the TLS secret's private key cannot be read");
  }
  if (!leaf.checkPrivateKey(key)) throw new Error("the TLS secret's private key does not belong to its first certificate");
  const notAfter = new Date(leaf.validTo);
  if (!(notAfter.getTime() > nowMs)) throw new Error(`the TLS certificate expired at ${leaf.validTo}`);
  if (host && !leaf.checkHost(host)) throw new Error(`the TLS certificate does not cover ${host}`);
  return { cert: `${certs.join("\n")}\n`, key: `${keys[0]}\n`, subject: leaf.subject, notAfter: notAfter.toISOString() };
}

/** Writes the chain and the key under `dir` (created 700), each 600. */
export function writeTls(dir: string, tls: TlsBundle): { cert: string; key: string } {
  const paths = { cert: `${dir}/cert.pem`, key: `${dir}/key.pem` };
  writeAtomic(paths.key, tls.key);
  writeAtomic(paths.cert, tls.cert);
  return paths;
}

/** The file system type `path` lives on, from /proc/mounts (null where there is none). */
export function mountTypeOf(path: string): string | null {
  try {
    let best: { at: string; type: string } | null = null;
    for (const line of readFileSync("/proc/mounts", "utf8").split("\n")) {
      const [, at, type] = line.split(" ");
      if (!at || !type) continue;
      if ((path === at || path.startsWith(at.endsWith("/") ? at : `${at}/`)) && (!best || at.length > best.at.length)) best = { at, type };
    }
    return best?.type ?? null;
  } catch {
    return null;
  }
}

export interface FetchTlsOptions {
  read: () => Promise<string>;
  dir: string;
  host?: string;
  log: (fields: Record<string, unknown>, msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
  firstRetryMs?: number;
  maxRetryMs?: number;
  /** Stop after this many failed reads (tests); retries for good by default. */
  maxAttempts?: number;
}

/** Reads, checks and writes the certificate, retrying a failure from 30 s, doubling up to 10 minutes. */
export async function fetchTls(o: FetchTlsOptions): Promise<TlsBundle> {
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  let delay = o.firstRetryMs ?? 30_000;
  for (let attempt = 1; ; attempt++) {
    try {
      const tls = parseTlsBundle(await o.read(), o.host);
      writeTls(o.dir, tls);
      o.log({ subject: tls.subject, notAfter: tls.notAfter, dir: o.dir, fs: mountTypeOf(o.dir) }, "TLS certificate read from Secret Manager through this image's attestation");
      return tls;
    } catch (e) {
      const error = (e as Error).message.slice(0, 200);
      if (o.maxAttempts !== undefined && attempt >= o.maxAttempts) throw new Error(error);
      o.log({ attempt, error, retryInSec: Math.round(delay / 1000) }, "TLS certificate not read yet; Caddy waits for it (no Let's Encrypt fallback)");
      await sleep(delay);
      delay = Math.min(delay * 2, o.maxRetryMs ?? 600_000);
    }
  }
}

if (import.meta.main) {
  const env = process.env;
  const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "enclave-tls", msg, ...fields }));
  const secret = env.TLS_SECRET;
  const provider = env.WIF_PROVIDER || env.LUNARCRUSH_WIF_PROVIDER;
  if (!secret || !provider) {
    log({}, "TLS_SECRET and WIF_PROVIDER must both be set");
    process.exit(2);
  }
  const dir = env.TLS_DIR || DEFAULT_TLS_DIR;
  if (mountTypeOf(dir) !== null && mountTypeOf(dir) !== "tmpfs") log({ dir, fs: mountTypeOf(dir) }, "warning: TLS_DIR is not on a memory-backed file system");
  await fetchTls({ read: () => enclaveSecret({ provider, secret }), dir, host: env.SIGNER_DOMAIN, log });
  process.exit(0);
}
