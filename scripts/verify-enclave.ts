/**
 * Checks the enclave signer from public data alone: anyone can run it.
 *
 *   pnpm verify:enclave            (add --direct to read the registry from Solana's public endpoint only)
 *
 * 1. Asks the enclave for an attestation token with a fresh random nonce.
 * 2. Verifies the token against Google's published signing keys: confidential hardware (AMD SEV),
 *    a production Confidential Space image with debugging disabled since boot, the image digest
 *    deployments/devnet.json records, the coordinator key it answers to, and both nonces (its own
 *    address, so the key is bound to this image, and ours, so the token is fresh).
 * 3. Checks that the attested address is in the registry's signer set on chain.
 * Exits 1 when any check fails.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "@solana/kit";
import { attestationKeys, Identifiers, readRegistry, verifyEnclaveToken } from "@tredio/sdk";
import { readRpc } from "./lib/read-rpc";

const ROOT = join(import.meta.dir, "..");
const D = JSON.parse(readFileSync(join(ROOT, "deployments/devnet.json"), "utf8")) as {
  accounts: { registry: Address };
  enclave: { url: string; imageDigest: string; image: string; commit: string; coordinator: string };
};
const E = D.enclave;
const nonce = `v${crypto.randomUUID().replaceAll("-", "")}`;
const res = await fetch(`${E.url}/attestation?nonce=${nonce}`);
if (!res.ok) {
  // A proxy's error page is HTML: its title says enough (525: the enclave's TLS is not up).
  const body = await res.text();
  const title = /<title>([^<]*)<\/title>/i.exec(body)?.[1]?.trim();
  console.log(`verify:enclave: the enclave answered ${res.status}${title ? ` (${title})` : `: ${body.slice(0, 200)}`}`);
  process.exit(1);
}
const { address, token } = (await res.json()) as { address: string; token: string };
const verdict = await verifyEnclaveToken(token, { signer: address, nonce, imageDigest: E.imageDigest, coordinatorKey: E.coordinator }, await attestationKeys());
const rpc = readRpc("devnet");
const reg = await readRegistry(rpc, D.accounts.registry, new Identifiers(rpc), Math.floor(Date.now() / 1000));
const inSet = reg.signers.includes(address);

const c = verdict.claims;
const row = (ok: boolean, what: string, detail = "") => console.log(`  ${ok ? "ok  " : "FAIL"}  ${what.padEnd(58)} ${detail}`);
console.log(`The enclave signer at ${E.url}`);
row(verdict.problems.every((p) => !p.includes("signature") && !p.includes("key Google")), "Google's attestation service signed the token", `issuer ${c?.iss}`);
row(!!c && ["GCP_AMD_SEV", "GCP_AMD_SEV_ES", "GCP_INTEL_TDX"].includes(c.hwmodel ?? ""), "It runs on confidential hardware", `${c?.hwmodel}`);
row(c?.swname === "CONFIDENTIAL_SPACE" && c?.dbgstat === "disabled-since-boot", "In Confidential Space, debugging off since boot (no operator access)", `${c?.swname}, ${c?.dbgstat}`);
row(!!c?.submods?.confidential_space?.support_attributes?.includes("STABLE"), "On Google's production image", `${(c?.submods?.confidential_space?.support_attributes ?? []).join(" ")}`);
row(c?.submods?.container?.image_digest === E.imageDigest, "Running the image deployments/devnet.json records", `${c?.submods?.container?.image_digest?.slice(0, 19)}... (commit ${E.commit})`);
row(!verdict.problems.some((p) => p.includes("coordinator")), "Answering only to the oracle coordinator's key", E.coordinator);
row(!verdict.problems.some((p) => p.includes("nonce") || p.includes("signer's key")), "The token names this signer's key and our fresh nonce", address);
row(inSet, "The attested key is in the registry's signer set on chain", `${reg.threshold} of ${reg.signers.length}`);
for (const p of verdict.problems) console.log(`        ${p}`);
const ok = verdict.ok && inSet;
console.log(ok ? "verify:enclave: the enclave signer checks out" : "verify:enclave: a check failed");
process.exit(ok ? 0 : 1);
