// One oracle signer. Each runs on its own host with its own key and its own view of the chain: it
// recomputes every proposed index from the readings sent along, re-fetches what it can check
// against public APIs, and signs only what passes. The registry accepts a report once a majority
// of its signer set signed the exact bytes.
//   SIGNER_KEYPAIR=<path> bun src/signer-server.ts
import { existsSync, readFileSync } from "node:fs";
import type { Address } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createRpc, keysFrom, loadKeypair, seedOf } from "@tredio/sdk";
import { Hono } from "hono";
import { Identifiers, readRegistry } from "@tredio/sdk";
import { METHOD } from "./method";
import { checkListing, checkReport, type CheckContext, type Proposal, spotCheck } from "./proposal";

const env = process.env;
const STARTED_AT = Math.floor(Date.now() / 1000);
const port = Number(env.PORT ?? 4610);
const keyPath = env.SIGNER_KEYPAIR ?? "";
if (!existsSync(keyPath)) throw new Error("SIGNER_KEYPAIR must point to this signer's keypair file");
const seed = seedOf(keyPath);
const me = await loadKeypair(keyPath);
const token = env.SIGNER_TOKEN ?? "";
if (token.length < 16) throw new Error("SIGNER_TOKEN must be at least 16 characters");
const deployment = JSON.parse(readFileSync(env.DEPLOYMENT_FILE ?? new URL("../../../deployments/devnet.json", import.meta.url).pathname, "utf8"));
const registry = deployment.accounts.registry as Address;
const rpc = createRpc({ cluster: (env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet", heliusKeys: keysFrom(env.HELIUS_API_KEYS), extraUrls: keysFrom(env.RPC_URLS) });
const ids = new Identifiers(rpc);
const maxSkewSec = Number(env.MAX_SKEW_SEC ?? 120);
const log = (fields: Record<string, unknown>, msg: string) => console.log(JSON.stringify({ service: "signer", msg, ...fields }));

const stats = { signed: 0, refused: 0, lastReason: null as string | null, lastSignedAt: null as number | null, spotChecks: 0, spotSkipped: 0 };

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

const app = new Hono();
app.get("/live", (c) => c.json({ live: true }));
app.get("/health", (c) => c.json({ ok: true, service: "signer", address: me.address, startedAt: STARTED_AT, ...stats }));
app.post("/v1/sign", async (c) => {
  if (c.req.header("authorization") !== `Bearer ${token}`) return c.json({ reason: "unauthorized" }, 401);
  const p = (await c.req.json().catch(() => null)) as Proposal | null;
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

const server = Bun.serve({ port, fetch: app.fetch });
log({ port: server.port, address: me.address }, "signer listening");
