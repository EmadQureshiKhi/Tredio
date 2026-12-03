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

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Each outbound request of a check (the enclave, Google's keys, the chain's signer set) gets this long. */
export const ENCLAVE_TIMEOUT_MS = 8_000;
/** A verified view is kept this long. */
export const ENCLAVE_OK_TTL_MS = 300_000;
/** A view that is not verified is kept only this long, so a passing outage clears soon. */
export const ENCLAVE_FAILED_TTL_MS = 30_000;

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 120);

/** Rejects with a timeout when `p` takes longer than `ms`. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export async function checkEnclave(dep: Deployment, signerSet: () => Promise<string[]>, fetchImpl: Fetch = fetch, now = Date.now(), timeoutMs = ENCLAVE_TIMEOUT_MS): Promise<EnclaveView> {
  const E = dep.enclave;
  const empty: EnclaveView = { configured: !!E, url: E?.url ?? null, verified: false, problems: [], signer: null, inSignerSet: false, hardware: null, software: null, debug: null, production: false, imageDigest: E?.imageDigest ?? null, image: E?.image ?? null, commit: E?.commit ?? null, coordinator: E?.coordinator ?? null, nonce: null, token: null, checkedAt: Math.floor(now / 1000) };
  if (!E) return { ...empty, problems: ["no enclave signer in this deployment"] };
  // Every outbound request gives up after timeoutMs, its body included.
  const timed: Fetch = (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  // The signer set comes from the chain, side by side with the enclave's answer; its failure is reported as its own.
  const signers = within(Promise.resolve().then(signerSet), timeoutMs, "the RPC read").then(
    (list) => ({ ok: true as const, list }),
    (e: unknown) => ({ ok: false as const, error: short(e) }),
  );
  const nonce = `api${crypto.randomUUID().replaceAll("-", "")}`;
  let address: string;
  let token: string;
  try {
    const res = await timed(`${E.url}/attestation?nonce=${nonce}`);
    if (!res.ok) return { ...empty, nonce, problems: [`the enclave answered ${res.status}`] };
    ({ address, token } = (await res.json()) as { address: string; token: string });
  } catch (e) {
    return { ...empty, nonce, problems: [`could not reach the enclave: ${short(e)}`] };
  }
  let keys: Awaited<ReturnType<typeof attestationKeys>>;
  try {
    keys = await attestationKeys(timed as never);
  } catch (e) {
    return { ...empty, nonce, signer: address, token, problems: [`could not fetch Google's attestation keys: ${short(e)}`] };
  }
  let verdict: Awaited<ReturnType<typeof verifyEnclaveToken>>;
  try {
    verdict = await verifyEnclaveToken(token, { signer: address, nonce, imageDigest: E.imageDigest, coordinatorKey: E.coordinator }, keys, Math.floor(now / 1000));
  } catch (e) {
    return { ...empty, nonce, signer: address, token, problems: [`the enclave's token could not be checked: ${short(e)}`] };
  }
  const set = await signers;
  const c: EnclaveClaims | null = verdict.claims;
  const inSignerSet = set.ok && set.list.includes(address);
  const problems = [...verdict.problems, ...(!set.ok ? [`could not read the registry's signer set from the chain: ${set.error}`] : inSignerSet ? [] : ["the attested key is not in the registry's signer set"])];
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
}

/**
 * The latest enclave view for the API: one check at a time however many callers ask, a verified
 * view kept for five minutes and any other for thirty seconds.
 */
export class EnclaveCache {
  private cached: { at: number; view: EnclaveView } | null = null;
  private inFlight: Promise<EnclaveView> | null = null;

  constructor(
    private readonly check: () => Promise<EnclaveView>,
    private readonly now: () => number = Date.now,
    private readonly ttl = { okMs: ENCLAVE_OK_TTL_MS, failedMs: ENCLAVE_FAILED_TTL_MS },
  ) {}

  get(): Promise<EnclaveView> {
    const c = this.cached;
    if (c && this.now() - c.at < (c.view.verified ? this.ttl.okMs : this.ttl.failedMs)) return Promise.resolve(c.view);
    this.inFlight ??= this.check()
      .then((view) => {
        this.cached = { at: this.now(), view };
        return view;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** How long a client may keep `view`: what is left of its time here, at most a minute. */
  maxAgeSec(view: EnclaveView): number {
    const c = this.cached;
    if (!c || c.view !== view) return 0;
    const left = (view.verified ? this.ttl.okMs : this.ttl.failedMs) - (this.now() - c.at);
    return Math.max(0, Math.min(60, Math.floor(left / 1000)));
  }
}
