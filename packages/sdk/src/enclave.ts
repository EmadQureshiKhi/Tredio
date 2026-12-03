// Checking the enclave signer's attestation, with nothing but public data. The signer runs in Google
// Cloud's Confidential Space: a hardened image on an AMD SEV Confidential VM that runs one container
// and lets no one, the operator included, log in. Google's attestation service checks the hardware
// and the boot, then signs a token naming the exact container image. The signer puts its own public
// key and the caller's fresh nonce in that token, so a valid token ties this key to that image in
// that enclave. Works in Node and in browsers (WebCrypto).

export const ATTESTATION_ISSUER = "https://confidentialcomputing.googleapis.com";
export const ENCLAVE_AUDIENCE = "https://tredio.bid/enclave-signer";
/** Hardware a Confidential Space token may name (Shielded VM alone is not confidential computing). */
export const CONFIDENTIAL_HARDWARE = ["GCP_AMD_SEV", "GCP_AMD_SEV_ES", "GCP_INTEL_TDX"] as const;

export interface EnclaveClaims {
  hwmodel?: string;
  swname?: string;
  swversion?: string[];
  dbgstat?: string;
  secboot?: boolean;
  aud?: string;
  iss?: string;
  exp?: number;
  iat?: number;
  eat_nonce?: string | string[];
  submods?: {
    confidential_space?: { support_attributes?: string[] };
    container?: { image_digest?: string; image_reference?: string; restart_policy?: string; env?: Record<string, string>; env_override?: Record<string, string> };
    gce?: { project_id?: string; zone?: string; instance_name?: string; instance_id?: string };
  };
}

export interface EnclaveExpectation {
  /** The signer's address: the token must carry it as a nonce. */
  signer: string;
  /** The verifier's fresh nonce: the token must carry it too. */
  nonce: string;
  /** The image the deployment records (sha256:...), when known. */
  imageDigest?: string;
  /** The coordinator key the signer must answer to, when known. */
  coordinatorKey?: string;
  audience?: string;
}

export interface EnclaveVerdict {
  ok: boolean;
  /** Each check that failed, in words. */
  problems: string[];
  claims: EnclaveClaims | null;
}

const b64urlBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const b64urlJson = <T>(s: string): T => JSON.parse(new TextDecoder().decode(b64urlBytes(s))) as T;

type Fetch = (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Google's signing keys for attestation tokens, from its OpenID discovery document. */
export async function attestationKeys(fetchImpl: Fetch = fetch as unknown as Fetch): Promise<Array<JsonWebKey & { kid?: string }>> {
  const disc = (await (await fetchImpl(`${ATTESTATION_ISSUER}/.well-known/openid-configuration`)).json()) as { jwks_uri: string };
  const jwks = (await (await fetchImpl(disc.jwks_uri)).json()) as { keys: Array<JsonWebKey & { kid?: string }> };
  return jwks.keys;
}

/** Checks a token's RS256 signature against Google's keys, then every claim the enclave signer relies on. */
export async function verifyEnclaveToken(token: string, expect: EnclaveExpectation, keys: Array<JsonWebKey & { kid?: string }>, now = Math.floor(Date.now() / 1000)): Promise<EnclaveVerdict> {
  const problems: string[] = [];
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, problems: ["not a JWT"], claims: null };
  const header = b64urlJson<{ alg?: string; kid?: string }>(parts[0]!);
  const claims = b64urlJson<EnclaveClaims>(parts[1]!);
  if (header.alg !== "RS256") problems.push(`signed with ${header.alg}, not RS256`);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) problems.push("signed by a key Google does not publish");
  else {
    const key = await crypto.subtle.importKey("jwk", { ...jwk, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!valid) problems.push("Google's signature does not verify");
  }
  if (claims.iss !== ATTESTATION_ISSUER) problems.push(`issuer is ${claims.iss}`);
  if (claims.aud !== (expect.audience ?? ENCLAVE_AUDIENCE)) problems.push(`audience is ${claims.aud}`);
  if (typeof claims.exp !== "number" || claims.exp < now) problems.push("the token has expired");
  if (!(CONFIDENTIAL_HARDWARE as readonly string[]).includes(claims.hwmodel ?? "")) problems.push(`hardware is ${claims.hwmodel}, not confidential computing`);
  if (claims.swname !== "CONFIDENTIAL_SPACE") problems.push(`software is ${claims.swname}, not Confidential Space`);
  if (claims.dbgstat !== "disabled-since-boot") problems.push(`debugging is ${claims.dbgstat}: a debug image allows the operator in`);
  if (!claims.submods?.confidential_space?.support_attributes?.includes("STABLE")) problems.push("not a production (STABLE) Confidential Space image");
  if (claims.secboot !== true) problems.push("secure boot is off");
  const nonces = Array.isArray(claims.eat_nonce) ? claims.eat_nonce : claims.eat_nonce ? [claims.eat_nonce] : [];
  if (!nonces.includes(expect.signer)) problems.push("the token does not name this signer's key");
  if (!nonces.includes(expect.nonce)) problems.push("the token does not carry the verifier's nonce (it may be replayed)");
  const container = claims.submods?.container;
  if (expect.imageDigest && container?.image_digest !== expect.imageDigest) problems.push(`image is ${container?.image_digest}, not ${expect.imageDigest}`);
  const env = { ...(container?.env ?? {}), ...(container?.env_override ?? {}) };
  if (expect.coordinatorKey && env.COORDINATOR_KEY !== expect.coordinatorKey) problems.push(`the signer answers to coordinator ${env.COORDINATOR_KEY}, not ${expect.coordinatorKey}`);
  return { ok: problems.length === 0, problems, claims };
}

/** A nonce the attestation service accepts: 10 to 74 characters, letters, digits, dash and underscore. */
export const isAttestationNonce = (n: string) => /^[A-Za-z0-9_-]{10,74}$/.test(n);
