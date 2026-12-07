// One oracle signer. Each runs on its own host with its own key and its own view of the chain: it
// recomputes every proposed index from the readings sent along, checks that each reading searched
// the terms the trend's listing binds over the method's window, counts those readings again itself
// from the public APIs (verify.ts), and signs only what passes. The registry accepts a report once
// a threshold of its signer set signed the exact bytes.
//   SIGNER_KEYPAIR=<path> SIGNER_TOKEN=<token> bun src/signer-server.ts
//
// Counting again: REVIEWS_URL is where the AI reviews listings recorded are read (the backend's
// public GET /v1/reviews/<hash>; a review is kept once its bodies hash to the chain's values).
// LUNARCRUSH_API_KEYS (optional, comma-separated; LUNARCRUSH_API_KEY for one) lets this signer count
// LunarCrush readings too, each through the key with the most calls left, until the keys have
// LUNARCRUSH_MIN_REMAINING calls left together; VERIFY_WAIT_MS bounds how long a proposal waits on the counts.
//
// Requests are authorized by the coordinator's signature over the exact body (COORDINATOR_KEY, its
// public key): a signer then holds nothing that would open another host, so reading one host's settings
// gives nobody a way to ask the others. SIGNER_TOKEN alone is for a local stack without that key.
//
// The enclave signer runs the same code in Confidential Space (deploy/enclave), where everything in
// its environment is published in its attestation, so it holds no secret at all:
// - SIGNER_KEY=generate makes a key in memory at start; it never touches a disk or leaves the enclave.
// - COORDINATOR_KEY names the coordinator's public key; it signs only requests that key signed.
// - ATTESTATION=confidential-space serves GET /attestation?nonce=..., a token from Google's
//   attestation service carrying this signer's address and the caller's nonce.
// - LUNARCRUSH_SECRET and LUNARCRUSH_WIF_PROVIDER (baked into the image) name the Secret Manager
//   version holding the LunarCrush keys and the workload identity provider that releases it only to
//   this image's digest (enclave-secret.ts), read again every hour so a key added there is used
//   without a reboot. WIF_PROVIDER is the provider's general name (LUNARCRUSH_WIF_PROVIDER still works).
//
// What a host keeps across restarts (STATE_DIR, a Docker volume; unset in the enclave, which keeps
// memory only): its counts (counts.json, saved every 30 s and at shutdown) and the run ids it signed
// with a hash of the exact bytes (signed-runs.json, written before each signature leaves), and the
// newest reading window it signed for each trend's source (signed-windows.json). It never signs
// different bytes under a run id it already signed, nor a window older than one it signed for that
// trend and source (signer-state.ts); WINDOW_RULE=log only logs the second, for a rollout's first cycles.
import { existsSync, readFileSync } from "node:fs";
import { type Address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { COORDINATOR_HEADERS, COORDINATOR_SKEW_SEC, coordinatorMessage, createRpc, ENCLAVE_AUDIENCE, Identifiers, isAttestationNonce, keysFrom, METHOD, readRegistry, seedOf, WIDE_SCALE } from "@tredio/sdk";
import { Hono } from "hono";
import { checkListing, checkReport, type CheckContext, MAX_RUN_ID_LEAD, parseReport, type Proposal, type ReportProposal } from "./proposal";
import { enclaveSecret, keepReading } from "./enclave-secret";
import { hashOf, readJson, SignedRuns, SignedWindows, writeAtomic } from "./signer-state";
import { INDEX_TOLERANCE_POINTS, MAX_UNVERIFIED_SHARE, Verifier, verifyProposal } from "./verify";

const env = process.env;
const STARTED_AT = Math.floor(Date.now() / 1000);
const port = Number(env.PORT ?? 4610);

/** This signer's key: a keypair file, or (SIGNER_KEY=generate) a fresh one held only in memory. */
function signerKey(): { seed: Uint8Array; address: Address; source: "file" | "memory" } {
  if (env.SIGNER_KEY === "generate") {
    const seed = ed25519.utils.randomSecretKey();
    return { seed, address: getAddressDecoder().decode(ed25519.getPublicKey(seed)), source: "memory" };
  }
  const keyPath = env.SIGNER_KEYPAIR ?? "";
  if (!existsSync(keyPath)) throw new Error("SIGNER_KEYPAIR must point to this signer's keypair file (or set SIGNER_KEY=generate)");
  const seed = seedOf(keyPath);
  return { seed, address: getAddressDecoder().decode(ed25519.getPublicKey(seed)), source: "file" };
}
const key = signerKey();
const me = { address: key.address };
const seed = key.seed;

// Who may ask for a signature: the coordinator's signature when COORDINATOR_KEY is set (the token is
// then not enough), else the shared token (a local stack).
const coordinatorKey = env.COORDINATOR_KEY ? Uint8Array.from(getAddressEncoder().encode(env.COORDINATOR_KEY as Address)) : null;
const token = coordinatorKey ? "" : (env.SIGNER_TOKEN ?? "");
if (!coordinatorKey && token.length < 16) throw new Error("set COORDINATOR_KEY (the coordinator's public key), or SIGNER_TOKEN of 16 characters or more for a local stack");
/** A proposal is at most 24 updates with their readings: well under this. */
const MAX_BODY_BYTES = 512 * 1024;

const attestation = env.ATTESTATION === "confidential-space" ? "confidential-space" : null;
const cluster = (env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet";
const deployment = JSON.parse(readFileSync(env.DEPLOYMENT_FILE ?? new URL(`../../../deployments/${cluster}.json`, import.meta.url).pathname, "utf8"));
const registry = deployment.accounts.registry as Address;
const rpc = createRpc({ cluster, heliusKeys: keysFrom(env.HELIUS_API_KEYS), extraUrls: keysFrom(env.RPC_URLS) });
const ids = new Identifiers(rpc);
const maxSkewSec = Number(env.MAX_SKEW_SEC ?? 120);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "signer", msg, ...fields }));
/** The coordinator gives a signer 10 s: the counts get at most this much of it, the chain read the rest. */
const verifyWaitMs = Number(env.VERIFY_WAIT_MS ?? 6_000);
/**
 * enforce (the default): a reading this signer counted differently, or too little of the index it
 * could count, refuses the item. log: the same checks run and are counted in /health and the log,
 * but do not refuse, for a rollout's first cycles; the recomputation and every other check still
 * refuse as always.
 */
const verifyMode: "enforce" | "log" = env.VERIFY_MODE === "log" ? "log" : "enforce";
const wouldRefuse = { count: 0, last: null as string | null };
/** enforce (the default): a reading window older than one this signer signed for that trend and source refuses the item; log: it is only logged and counted. */
const windowRule: "enforce" | "log" = env.WINDOW_RULE === "log" ? "log" : "enforce";
const olderWindows = { count: 0, last: null as string | null };
// The backend that serves the reviews listings recorded (anyone's copy works: each is checked against the chain's hashes). #mainnet
const reviewsUrl = env.REVIEWS_URL || (cluster === "devnet" ? "https://api.tredio.bid" : null);
const verifier = new Verifier({
  lunarcrushKeys: keysFrom(env.LUNARCRUSH_API_KEYS),
  lunarcrushKey: env.LUNARCRUSH_API_KEY?.trim() || undefined,
  lunarcrushMinRemaining: env.LUNARCRUSH_MIN_REMAINING ? Number(env.LUNARCRUSH_MIN_REMAINING) : undefined,
  reviewsUrl,
  log,
});

// What a host keeps across restarts. The enclave sets no STATE_DIR: it has no disk, and its key is
// new at every boot, so it has signed nothing it must remember.
const stateDir = env.STATE_DIR?.trim() || null;
const countsFile = stateDir ? `${stateDir}/counts.json` : null;
const runsFile = stateDir ? `${stateDir}/signed-runs.json` : null;
const windowsFile = stateDir ? `${stateDir}/signed-windows.json` : null;
const state = { dir: stateDir, restoredCounts: 0, countsProblem: null as string | null, runsProblem: null as string | null, savedAt: null as number | null, saveError: null as string | null };
const signedRuns = new SignedRuns(MAX_RUN_ID_LEAD, runsFile ? (json) => writeAtomic(runsFile, json) : null);
const signedWindows = new SignedWindows(windowsFile ? (json) => writeAtomic(windowsFile, json) : null);
if (windowsFile) {
  const saved = readJson(windowsFile);
  if (!saved.problem && !signedWindows.restore(saved.value)) log({ file: windowsFile }, "signed windows unreadable: starting with none");
}
if (countsFile) {
  const saved = readJson(countsFile);
  state.restoredCounts = saved.problem ? 0 : verifier.restore(saved.value);
  state.countsProblem = saved.problem ?? (state.restoredCounts === 0 ? "nothing to restore" : null);
  log({ file: countsFile, restored: state.restoredCounts, problem: state.countsProblem }, "counts restored");
}
if (runsFile) {
  const saved = readJson(runsFile);
  if (saved.problem || !signedRuns.restore(saved.value)) state.runsProblem = saved.problem ?? "not a record of signed run ids";
}
// A key that outlives restarts without its record (no STATE_DIR, a new volume, a damaged file) may
// have signed run ids it no longer knows: it refuses ids it could have signed until the chain passes them.
if (key.source === "file" && (!runsFile || state.runsProblem)) {
  signedRuns.lost(STARTED_AT);
  log({ problem: state.runsProblem ?? "no STATE_DIR" }, "no record of signed run ids: refusing the run ids this key may have signed before");
  // The floor comes from the chain's last run id now, at start (a later read would only raise it, so a
  // standby first asked hours later would refuse for nothing); retried until the chain answers.
  const settle = (delayMs: number): void => {
    readRegistry(rpc, registry, ids, Math.floor(Date.now() / 1000))
      .then((chain) => {
        signedRuns.prune(chain.lastRunId);
        log({ refusesRunIdsUpTo: signedRuns.floor?.toString() ?? null }, "signed run ids: floor set");
      })
      .catch(() => setTimeout(() => settle(Math.min(delayMs * 2, 60_000)), delayMs));
  };
  if (import.meta.main) settle(2_000);
}
let savedChanges = -1;
function saveCounts(): void {
  if (!countsFile || verifier.changes === savedChanges) return;
  try {
    const changes = verifier.changes;
    writeAtomic(countsFile, JSON.stringify(verifier.snapshot()));
    savedChanges = changes;
    state.savedAt = Math.floor(Date.now() / 1000);
    state.saveError = null;
  } catch (e) {
    state.saveError = (e as Error).message.slice(0, 200);
    log({ error: state.saveError }, "counts not saved");
  }
}
if (countsFile && import.meta.main) setInterval(saveCounts, 30_000);

// The enclave cannot be given a secret in its (published) environment: it reads its LunarCrush keys
// from Secret Manager through its own attestation (enclave-secret.ts), retrying until it is granted,
// and again every hour, so a key added to the secret is used without a reboot.
const secretKeys = { source: verifier.hasLunarcrush ? ("env" as const) : null as "env" | "secret" | null, lastError: null as string | null, readAt: null as number | null };
const wifProvider = env.WIF_PROVIDER || env.LUNARCRUSH_WIF_PROVIDER;
if (env.LUNARCRUSH_SECRET && wifProvider && attestation) {
  keepReading({
    read: () => enclaveSecret({ provider: wifProvider, secret: env.LUNARCRUSH_SECRET! }),
    onValue: (value) => {
      const before = verifier.lunarcrushKeyStats.length;
      const n = verifier.addLunarcrushKeys(keysFrom(value));
      secretKeys.source = "secret";
      secretKeys.lastError = null;
      secretKeys.readAt = Math.floor(Date.now() / 1000);
      if (n !== before) log({ keys: n, added: n - before }, "LunarCrush keys read from Secret Manager through this image's attestation");
    },
    onError: (e, retryInMs) => {
      secretKeys.lastError = e.message.slice(0, 200);
      log({ error: secretKeys.lastError, retryInSec: Math.round(retryInMs / 1000) }, "LunarCrush keys not read");
    },
  });
}

const stats = { signed: 0, refused: 0, lastReason: null as string | null, lastSignedAt: null as number | null, attestations: 0 };

/** Why this signer refuses `p` (null: it may sign), and the items refused only while its own counts finish. */
export async function decideOn(p: Proposal, now = Math.floor(Date.now() / 1000)): Promise<{ reason: string | null; counting: number[] }> {
  const deadline = Date.now() + verifyWaitMs;
  const chain = await readRegistry(rpc, registry, ids, now);
  if (!chain.signers.includes(me.address)) return { reason: "this signer is not in the registry's signer set", counting: [] };
  const c: CheckContext = { registry, chain, now, method: METHOD, maxSkewSec, minConfirmNetflowUsd: METHOD.nansen.minConfirmNetflowUsd };
  const reason = p.kind === "report" ? checkReport(p, c) : p.kind === "listing" ? checkListing(p, c) : "unknown proposal";
  if (reason) return { reason, counting: [] };
  if (p.kind === "report") {
    // Before any count: other bytes under a run id this signer already signed are refused outright.
    signedRuns.prune(chain.lastRunId);
    const bytes = Buffer.from(p.bytes, "base64");
    const run = signedRuns.problem(parseReport(bytes).runId, hashOf(bytes));
    if (run) return { reason: run, counting: [] };
  }
  // A reading window older than one this signer already signed for that trend and source.
  const older = p.kind === "report" ? olderWindowsIn(p) : [];
  if (older.length > 0) {
    olderWindows.count++;
    olderWindows.last = older.join("; ");
    log({ reason: olderWindows.last, mode: windowRule }, windowRule === "log" ? "older window would refuse" : "older window refused");
  }
  // Every reading counted again at once, each source at its own polite pace, within the wait.
  const { reason: refused, counting } = await verifyProposal(p, chain, verifier, (n) => ids.listing(n), METHOD, deadline);
  if (refused && verifyMode === "log") {
    wouldRefuse.count++;
    wouldRefuse.last = refused;
    log({ kind: p.kind, reason: refused, mode: "log" }, "verification would refuse");
    return { reason: windowRule === "enforce" && older.length > 0 ? older.join("; ") : null, counting: [] };
  }
  const reasons = [...(refused ? [refused] : []), ...(windowRule === "enforce" ? older : [])];
  return { reason: reasons.length > 0 ? reasons.join("; ") : null, counting };
}

/** Each update of a report whose readings include a window older than one this signer signed for that trend and source, named as the coordinator reads refusals. */
export function olderWindowsIn(p: ReportProposal): string[] {
  const r = parseReport(Buffer.from(p.bytes, "base64"));
  return r.updates.flatMap((u, i) => {
    const why = signedWindows.problem(u.number, (p.items[i]?.readings ?? {}) as Parameters<SignedWindows["problem"]>[1]);
    return why ? [`update ${i}: ${why}`] : [];
  });
}

/** What can be told before reading the body: the token, or a coordinator signature header with a fresh timestamp. */
export function plausible(headers: (name: string) => string | undefined, now = Math.floor(Date.now() / 1000)): boolean {
  if (!coordinatorKey) return headers("authorization") === `Bearer ${token}`;
  const ts = Number(headers(COORDINATOR_HEADERS.timestamp));
  return Boolean(headers(COORDINATOR_HEADERS.signature)) && Number.isFinite(ts) && Math.abs(now - ts) <= COORDINATOR_SKEW_SEC;
}

/** Whether a request comes from the coordinator: its signature over the exact body (or, without a coordinator key, the token). */
export function authorized(headers: (name: string) => string | undefined, body: string, now = Math.floor(Date.now() / 1000)): boolean {
  if (!coordinatorKey) return Boolean(token) && headers("authorization") === `Bearer ${token}`;
  const sig = headers(COORDINATOR_HEADERS.signature);
  const ts = Number(headers(COORDINATOR_HEADERS.timestamp));
  if (!sig || !Number.isFinite(ts) || Math.abs(now - ts) > COORDINATOR_SKEW_SEC) return false;
  try {
    return ed25519.verify(Buffer.from(sig, "base64"), coordinatorMessage(ts, body), coordinatorKey);
  } catch {
    return false;
  }
}

/** A token from Confidential Space's launcher, naming this signer's address and the caller's nonce. */
let lastAttestationAt = 0;
async function attest(nonce: string): Promise<string> {
  const res = await fetch("http://localhost/v1/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ audience: ENCLAVE_AUDIENCE, token_type: "OIDC", nonces: [me.address, nonce] }),
    unix: "/run/container_launcher/teeserver.sock",
  } as RequestInit);
  if (!res.ok) throw new Error(`attestation service answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.text()).trim();
}

const app = new Hono();
app.get("/live", (c) => c.json({ live: true }));
app.get("/health", (c) =>
  c.json({
    ok: true,
    service: "signer",
    address: me.address,
    key: key.source,
    attestation,
    coordinatorKey: env.COORDINATOR_KEY ?? null,
    auth: coordinatorKey ? "coordinator signature" : "token",
    startedAt: STARTED_AT,
    ...stats,
    // What this signer counts again itself, and the rules it signs by.
    verification: {
      mode: verifyMode,
      wouldRefuse,
      windowRule,
      olderWindows,
      lunarcrush: verifier.hasLunarcrush,
      lunarcrushKeys: secretKeys.source,
      lunarcrushKeyError: secretKeys.lastError,
      lunarcrushKeysReadAt: secretKeys.readAt,
      lunarcrushRemaining: verifier.lunarcrushRemaining,
      reviewsUrl,
      toleranceIndexPoints: INDEX_TOLERANCE_POINTS,
      maxUnverifiedShare: MAX_UNVERIFIED_SHARE,
      // Trends listed from this time on are measured on the wider scale: every signer and the coordinator must name the same.
      wideScaleFromSec: WIDE_SCALE.fromSec,
      waitMs: verifyWaitMs,
      ...verifier.stats,
      // Per source: requests sent, values found, failures by why, answers without a request, cache hits, recounts.
      sources: verifier.sources,
      // Each LunarCrush key by the first 8 hex characters of its SHA-256, never the key.
      lunarcrushKeyStats: verifier.lunarcrushKeyStats,
      cacheEntries: verifier.cacheSize,
    },
    state: { ...state, signedRuns: signedRuns.size, refusesRunIdsUpTo: signedRuns.floor?.toString() ?? null, signedWindows: signedWindows.size },
  }),
);
app.get("/attestation", async (c) => {
  c.header("access-control-allow-origin", "*");
  if (!attestation) return c.json({ reason: "this signer runs outside an enclave" }, 404);
  const nonce = c.req.query("nonce") ?? "";
  if (!isAttestationNonce(nonce)) return c.json({ reason: "nonce: 10 to 74 characters, letters, digits, dash and underscore" }, 400);
  // Google allows a few tokens a second per project; one a second here keeps well under it.
  const now = Date.now();
  if (now - lastAttestationAt < 1000) return c.json({ reason: "one attestation a second; try again" }, 429);
  lastAttestationAt = now;
  try {
    const t = await attest(nonce);
    stats.attestations++;
    return c.json({ address: me.address, nonce, audience: ENCLAVE_AUDIENCE, token: t });
  } catch (e) {
    return c.json({ reason: (e as Error).message }, 502);
  }
});
app.post("/v1/sign", async (c) => {
  // Refused before the body is read when the headers already fail, and the body is capped.
  if (!plausible((n) => c.req.header(n))) return c.json({ reason: "unauthorized" }, 401);
  if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) return c.json({ reason: "too large" }, 413);
  const body = await c.req.text();
  if (body.length > MAX_BODY_BYTES) return c.json({ reason: "too large" }, 413);
  if (!authorized((n) => c.req.header(n), body)) return c.json({ reason: "unauthorized" }, 401);
  let p: Proposal | null = null;
  try {
    p = JSON.parse(body) as Proposal;
  } catch {
    p = null;
  }
  if (!p || typeof p.bytes !== "string") return c.json({ reason: "bad proposal" }, 400);
  const decided = await decideOn(p).catch((e: Error) => ({ reason: `could not check: ${e.message.slice(0, 120)}`, counting: [] as number[] }));
  const bytes = Buffer.from(p.bytes, "base64");
  // The run id is claimed for these exact bytes (on disk first, on a host) with nothing awaited between
  // the check and the signature, so two requests under one run id cannot both be signed.
  const reason = decided.reason ?? (p.kind === "report" ? signedRuns.claim(parseReport(bytes).runId, hashOf(bytes), Math.floor(Date.now() / 1000)) : null);
  if (reason) {
    stats.refused++;
    stats.lastReason = reason;
    log({ kind: p.kind, reason, counting: decided.counting }, "refused");
    return c.json({ reason, counting: decided.counting }, 422);
  }
  const signature = ed25519.sign(bytes, seed);
  if (p.kind === "report") {
    const r = parseReport(bytes);
    for (const [i, u] of r.updates.entries()) signedWindows.record(u.number, (p.items[i]?.readings ?? {}) as Parameters<SignedWindows["record"]>[1]);
  }
  stats.signed++;
  stats.lastSignedAt = Math.floor(Date.now() / 1000);
  return c.json({ address: me.address, signature: Buffer.from(signature).toString("base64") });
});

if (import.meta.main) {
  const server = Bun.serve({ port, fetch: app.fetch, maxRequestBodySize: MAX_BODY_BYTES });
  log({ port: server.port, address: me.address, key: key.source, attestation, coordinator: env.COORDINATOR_KEY ?? null, stateDir }, "signer listening");
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      saveCounts();
      server.stop();
      process.exit(0);
    });
  }
}
