import { describe, expect, test } from "bun:test";
import { loadDeployment } from "../src/deployment";
import { checkEnclave, ENCLAVE_FAILED_TTL_MS, ENCLAVE_OK_TTL_MS, EnclaveCache, type EnclaveView } from "../src/enclave";
import { json } from "./helpers";

const dep = loadDeployment("devnet");
const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
/** A token whose shape parses; its signature never verifies, which is a problem the check reports, not an error. */
const token = `${b64url({ alg: "RS256", kid: "k1" })}.${b64url({ iss: "x" })}.c2ln`;
const SIGNER = "AjMMEss8dd4NKji8bevRY6Q4tyS1AQsQ7J2myjfXBjYB";
/** The enclave and Google's key endpoints answering. */
const answering = async (url: string) => {
  if (url.includes("/attestation?nonce=")) return json({ address: SIGNER, token });
  if (url.includes("openid-configuration")) return json({ jwks_uri: "https://keys.example/jwks" });
  if (url.includes("jwks")) return json({ keys: [] });
  throw new Error(`unexpected ${url}`);
};
/** A fetch that never answers: only its signal ends the wait. */
const hanging = (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));

describe("the enclave view", () => {
  test("a deployment without an enclave says so, never verified", async () => {
    const v = await checkEnclave({ ...dep, enclave: undefined }, async () => []);
    expect(v.configured).toBe(false);
    expect(v.verified).toBe(false);
  });
  test("an enclave that cannot be reached is not verified, with the reason", async () => {
    const v = await checkEnclave(dep, async () => dep.oracle.signers, (async () => {
      throw new Error("connection refused");
    }) as never);
    expect(v.verified).toBe(false);
    expect(v.problems[0]).toContain("could not reach the enclave");
  });
  test("an enclave answering with an error is not verified", async () => {
    const v = await checkEnclave(dep, async () => [], (async () => new Response("no", { status: 502 })) as never);
    expect(v.verified).toBe(false);
    expect(v.problems[0]).toContain("502");
  });

  test("a failed read of the signer set from the chain is reported as that, not as an unreachable enclave", async () => {
    const v = await checkEnclave(dep, async () => {
      throw new Error("429 Too Many Requests");
    }, answering);
    expect(v.verified).toBe(false);
    expect(v.signer).toBe(SIGNER);
    expect(v.problems).toContain("could not read the registry's signer set from the chain: 429 Too Many Requests");
    expect(v.problems.some((p) => p.includes("could not reach the enclave"))).toBe(false);
    expect(v.problems.some((p) => p.includes("not in the registry's signer set"))).toBe(false);
    // Read, the set is checked as before.
    const read = await checkEnclave(dep, async () => [SIGNER], answering);
    expect(read.inSignerSet).toBe(true);
    expect(read.problems.some((p) => p.includes("signer set"))).toBe(false);
  });

  test("every outbound request gives up after the timeout: the enclave, Google's keys and the chain", async () => {
    const started = Date.now();
    const enclave = await checkEnclave(dep, async () => [SIGNER], hanging, Date.now(), 30);
    expect(enclave.problems[0]).toStartWith("could not reach the enclave");
    const keys = await checkEnclave(dep, async () => [SIGNER], (url, init) => (url.includes("/attestation") ? answering(url) : hanging(url, init)), Date.now(), 30);
    expect(keys.problems[0]).toStartWith("could not fetch Google's attestation keys");
    const chain = await checkEnclave(dep, () => new Promise<string[]>(() => {}), answering, Date.now(), 30);
    expect(chain.problems).toContain("could not read the registry's signer set from the chain: the RPC read timed out after 0.03 s");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("the enclave view's cache", () => {
  const view = (verified: boolean): EnclaveView => ({ verified } as EnclaveView);

  test("one check at a time however many ask, a verified view kept five minutes and any other thirty seconds", async () => {
    let t = 0;
    let checks = 0;
    let release: () => void = () => {};
    let verified = false;
    const cache = new EnclaveCache(
      () =>
        new Promise<EnclaveView>((resolve) => {
          checks++;
          release = () => resolve(view(verified));
        }),
      () => t,
    );
    // A cold cache under load starts a single check.
    const asks = Array.from({ length: 50 }, () => cache.get());
    expect(checks).toBe(1);
    release();
    const views = await Promise.all(asks);
    expect(new Set(views).size).toBe(1);
    // Not verified: kept only briefly, and clients may keep it no longer than that.
    expect(cache.maxAgeSec(views[0]!)).toBe(30);
    t += ENCLAVE_FAILED_TTL_MS - 1;
    await cache.get();
    expect(checks).toBe(1);
    t += 1;
    verified = true;
    const next = cache.get();
    expect(checks).toBe(2);
    release();
    const ok = await next;
    expect(ok.verified).toBe(true);
    expect(cache.maxAgeSec(ok)).toBe(60);
    t += ENCLAVE_OK_TTL_MS - 1;
    await cache.get();
    expect(checks).toBe(2);
    expect(cache.maxAgeSec(ok)).toBe(0);
    t += 1;
    void cache.get();
    expect(checks).toBe(3);
    release();
  });

  test("a check that throws is not kept, and the next ask starts a new one", async () => {
    let checks = 0;
    const cache = new EnclaveCache(async () => {
      checks++;
      throw new Error("unexpected");
    });
    await expect(cache.get()).rejects.toThrow("unexpected");
    await expect(cache.get()).rejects.toThrow("unexpected");
    expect(checks).toBe(2);
  });
});
