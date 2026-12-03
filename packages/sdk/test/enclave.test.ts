import { beforeAll, describe, expect, test } from "bun:test";
import { ATTESTATION_ISSUER, ENCLAVE_AUDIENCE, type EnclaveClaims, isAttestationNonce, verifyEnclaveToken } from "../src";

// A stand-in for Google's attestation key, so every claim check runs against a real RS256 signature.
let keys: Array<JsonWebKey & { kid?: string }>;
let privateKey: CryptoKey;
const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const now = 1_800_000_000;
const signer = "77oTpHqeSoWSKnZHq1Yw3GFYCeycLiVf2HFXzfMbhMBv";
const nonce = "verifier-nonce-123";
const digest = "sha256:abc";
const coordinator = "FnXUFEWSL6qgjmCBJWqfhhTXtVkSdJGw1qxZQ9Vs4phu";

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  privateKey = pair.privateKey;
  keys = [{ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" }];
});

const good = (): EnclaveClaims => ({
  iss: ATTESTATION_ISSUER,
  aud: ENCLAVE_AUDIENCE,
  exp: now + 3600,
  iat: now,
  hwmodel: "GCP_AMD_SEV",
  swname: "CONFIDENTIAL_SPACE",
  dbgstat: "disabled-since-boot",
  secboot: true,
  eat_nonce: [signer, nonce],
  submods: { confidential_space: { support_attributes: ["LATEST", "STABLE", "USABLE"] }, container: { image_digest: digest, env_override: { COORDINATOR_KEY: coordinator } } },
});

async function token(claims: EnclaveClaims, kid = "k1"): Promise<string> {
  const head = b64url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", kid })));
  const body = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}
const expectation = { signer, nonce, imageDigest: digest, coordinatorKey: coordinator };

describe("the enclave signer's attestation", () => {
  test("a production Confidential Space token naming this signer, nonce, image and coordinator passes", async () => {
    const v = await verifyEnclaveToken(await token(good()), expectation, keys, now);
    expect(v.problems).toEqual([]);
    expect(v.ok).toBe(true);
  });

  test("each claim it relies on is checked", async () => {
    const cases: Array<[string, (c: EnclaveClaims) => void]> = [
      ["debug", (c) => (c.dbgstat = "enabled")],
      ["Shielded VM", (c) => (c.hwmodel = "GCP_SHIELDED_VM")],
      ["not Confidential Space", (c) => (c.swname = "GCE")],
      ["not production", (c) => (c.submods!.confidential_space!.support_attributes = ["EXPERIMENTAL"])],
      ["another signer", (c) => (c.eat_nonce = ["someone-else-entirely", nonce])],
      ["replayed", (c) => (c.eat_nonce = [signer, "an-old-nonce-000"])],
      ["another image", (c) => (c.submods!.container!.image_digest = "sha256:other")],
      ["another coordinator", (c) => (c.submods!.container!.env_override = { COORDINATOR_KEY: "x" })],
      ["expired", (c) => (c.exp = now - 1)],
      ["another audience", (c) => (c.aud = "https://example.com")],
    ];
    for (const [name, change] of cases) {
      const c = good();
      change(c);
      const v = await verifyEnclaveToken(await token(c), expectation, keys, now);
      expect({ name, ok: v.ok }).toEqual({ name, ok: false });
    }
  });

  test("a token signed by an unknown key, or altered after signing, fails", async () => {
    expect((await verifyEnclaveToken(await token(good(), "k2"), expectation, keys, now)).ok).toBe(false);
    const [h, , s] = (await token(good())).split(".");
    const forged = `${h}.${b64url(new TextEncoder().encode(JSON.stringify({ ...good(), hwmodel: "GCP_AMD_SEV" , dbgstat: "disabled-since-boot", aud: "x" })))}.${s}`;
    expect((await verifyEnclaveToken(forged, expectation, keys, now)).problems).toContain("Google's signature does not verify");
  });

  test("nonces follow the attestation service's rule", () => {
    expect(isAttestationNonce("abcdefghij")).toBe(true);
    expect(isAttestationNonce("short")).toBe(false);
    expect(isAttestationNonce("has space here")).toBe(false);
  });
});
