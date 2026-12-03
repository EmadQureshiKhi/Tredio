// One oracle signer. Each runs on its own host with its own key and its own view of the chain: it
// recomputes every proposed index from the readings sent along, re-fetches what it can check
// against public APIs, and signs only what passes. The registry accepts a report once a majority
// of its signer set signed the exact bytes.
//   SIGNER_KEYPAIR=<path> SIGNER_TOKEN=<token> bun src/signer-server.ts
//
// The enclave signer runs the same code in Confidential Space (deploy/enclave), where everything in
// its environment is published in its attestation, so it holds no secret at all:
// - SIGNER_KEY=generate makes a key in memory at start; it never touches a disk or leaves the enclave.
// - COORDINATOR_KEY names the coordinator's public key; it signs only requests that key signed.
// - ATTESTATION=confidential-space serves GET /attestation?nonce=..., a token from Google's
//   attestation service carrying this signer's address and the caller's nonce.
import { existsSync, readFileSync } from "node:fs";
import { type Address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { COORDINATOR_HEADERS, COORDINATOR_SKEW_SEC, coordinatorMessage, createRpc, ENCLAVE_AUDIENCE, Identifiers, isAttestationNonce, keysFrom, readRegistry, seedOf } from "@tredio/sdk";
import { Hono } from "hono";
import { METHOD } from "./method";
import { checkListing, checkReport, type CheckContext, type Proposal, spotCheck } from "./proposal";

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

// Who may ask for a signature: the shared token, the coordinator's signature, or both.
const token = env.SIGNER_TOKEN ?? "";
const coordinatorKey = env.COORDINATOR_KEY ? Uint8Array.from(getAddressEncoder().encode(env.COORDINATOR_KEY as Address)) : null;
if (token.length < 16 && !coordinatorKey) throw new Error("set SIGNER_TOKEN (16 characters or more) or COORDINATOR_KEY");
if (token && token.length < 16) throw new Error("SIGNER_TOKEN must be at least 16 characters");

const attestation = env.ATTESTATION === "confidential-space" ? "confidential-space" : null;
const deployment = JSON.parse(readFileSync(env.DEPLOYMENT_FILE ?? new URL("../../../deployments/devnet.json", import.meta.url).pathname, "utf8"));
const registry = deployment.accounts.registry as Address;
const rpc = createRpc({ cluster: (env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet", heliusKeys: keysFrom(env.HELIUS_API_KEYS), extraUrls: keysFrom(env.RPC_URLS) });
const ids = new Identifiers(rpc);
const maxSkewSec = Number(env.MAX_SKEW_SEC ?? 120);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "signer", msg, ...fields }));

const stats = { signed: 0, refused: 0, lastReason: null as string | null, lastSignedAt: null as number | null, spotChecks: 0, spotSkipped: 0, attestations: 0 };

export async function decideOn(p: Proposal, now = Math.floor(Date.now() / 1000)): Promise<string | null> {
  const chain = await readRegistry(rpc, registry, ids, now);
  if (!chain.signers.includes(me.address)) return "this signer is not in the registry's signer set";
  const c: CheckContext = { registry, chain, now, method: METHOD, maxSkewSec, minConfirmNetflowUsd: METHOD.nansen.minConfirmNetflowUsd };
  const reason = p.kind === "report" ? checkReport(p, c) : p.kind === "listing" ? checkListing(p, c) : "unknown proposal";
  if (reason) return reason;
  for (const readings of p.kind === "report" ? p.items.map((i) => i.readings) : [p.readings]) {
    const s = await spotCheck(readings, fetch);
    for (const x of s.checks) x.found === null ? stats.spotSkipped++ : stats.spotChecks++;
    if (s.reason) return s.reason;
  }
  return null;
}

/** Whether a request comes from the coordinator: its shared token, or its signature over the exact body. */
export function authorized(headers: (name: string) => string | undefined, body: string, now = Math.floor(Date.now() / 1000)): boolean {
  if (token && headers("authorization") === `Bearer ${token}`) return true;
  if (!coordinatorKey) return false;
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
app.get("/health", (c) => c.json({ ok: true, service: "signer", address: me.address, key: key.source, attestation, coordinatorKey: env.COORDINATOR_KEY ?? null, startedAt: STARTED_AT, ...stats }));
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
  const body = await c.req.text();
  if (!authorized((n) => c.req.header(n), body)) return c.json({ reason: "unauthorized" }, 401);
  let p: Proposal | null = null;
  try {
    p = JSON.parse(body) as Proposal;
  } catch {
    p = null;
  }
  if (!p || typeof p.bytes !== "string") return c.json({ reason: "bad proposal" }, 400);
  const reason = await decideOn(p).catch((e: Error) => `could not check: ${e.message.slice(0, 120)}`);
  if (reason) {
    stats.refused++;
    stats.lastReason = reason;
    log({ kind: p.kind, reason }, "refused");
    return c.json({ reason }, 422);
  }
  const bytes = Buffer.from(p.bytes, "base64");
  const signature = ed25519.sign(bytes, seed);
  stats.signed++;
  stats.lastSignedAt = Math.floor(Date.now() / 1000);
  return c.json({ address: me.address, signature: Buffer.from(signature).toString("base64") });
});

if (import.meta.main) {
  const server = Bun.serve({ port, fetch: app.fetch });
  log({ port: server.port, address: me.address, key: key.source, attestation, coordinator: env.COORDINATOR_KEY ?? null }, "signer listening");
}
