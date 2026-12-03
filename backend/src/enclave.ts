// The enclave signer's attestation, checked here so the app can show it: a fresh nonce, Google's
// token from the enclave, and the SDK's check of every claim. The raw token comes back too, so
// anyone can check it again themselves (pnpm verify:enclave does the same from scratch).
import { attestationKeys, type EnclaveClaims, verifyEnclaveToken } from "@tredio/sdk";
import type { Deployment } from "./deployment";

export interface EnclaveView {
  configured: boolean;
  url: string | null;
  /** Every check passed and the attested key is in the registry's signer set. */
  verified: boolean;
  problems: string[];
  signer: string | null;
  inSignerSet: boolean;
  hardware: string | null;
  software: string | null;
  debug: string | null;
  production: boolean;
  imageDigest: string | null;
  image: string | null;
  commit: string | null;
  coordinator: string | null;
  nonce: string | null;
  token: string | null;
  checkedAt: number;
}

type Fetch = (url: string) => Promise<Response>;

export async function checkEnclave(dep: Deployment, signerSet: () => Promise<string[]>, fetchImpl: Fetch = fetch, now = Date.now()): Promise<EnclaveView> {
  const E = dep.enclave;
  const empty: EnclaveView = { configured: !!E, url: E?.url ?? null, verified: false, problems: [], signer: null, inSignerSet: false, hardware: null, software: null, debug: null, production: false, imageDigest: E?.imageDigest ?? null, image: E?.image ?? null, commit: E?.commit ?? null, coordinator: E?.coordinator ?? null, nonce: null, token: null, checkedAt: Math.floor(now / 1000) };
  if (!E) return { ...empty, problems: ["no enclave signer in this deployment"] };
  const nonce = `api${crypto.randomUUID().replaceAll("-", "")}`;
  try {
    const res = await fetchImpl(`${E.url}/attestation?nonce=${nonce}`);
    if (!res.ok) return { ...empty, nonce, problems: [`the enclave answered ${res.status}`] };
    const { address, token } = (await res.json()) as { address: string; token: string };
    const [verdict, signers] = await Promise.all([verifyEnclaveToken(token, { signer: address, nonce, imageDigest: E.imageDigest, coordinatorKey: E.coordinator }, await attestationKeys(fetchImpl as never), Math.floor(now / 1000)), signerSet()]);
    const c: EnclaveClaims | null = verdict.claims;
    const inSignerSet = signers.includes(address);
    const problems = [...verdict.problems, ...(inSignerSet ? [] : ["the attested key is not in the registry's signer set"])];
    return {
      ...empty,
      verified: verdict.ok && inSignerSet,
      problems,
      signer: address,
      inSignerSet,
      hardware: c?.hwmodel ?? null,
      software: c?.swname ?? null,
      debug: c?.dbgstat ?? null,
      production: !!c?.submods?.confidential_space?.support_attributes?.includes("STABLE"),
      imageDigest: c?.submods?.container?.image_digest ?? null,
      nonce,
      token,
    };
  } catch (e) {
    return { ...empty, nonce, problems: [`could not reach the enclave: ${(e as Error).message.slice(0, 120)}`] };
  }
}
