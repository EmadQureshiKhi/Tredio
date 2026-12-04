import { describe, expect, test } from "bun:test";
import { enclaveSecret, STS_AUDIENCE, STS_URL } from "../src/enclave-secret";

const provider = "//iam.googleapis.com/projects/1028146563841/locations/global/workloadIdentityPools/tredio-enclave/providers/confidential-space";
const secret = "projects/tredio-514307/secrets/tredio-lunarcrush-keys/versions/latest";

function google(opts: { refuseSts?: boolean; refuseSecret?: boolean } = {}) {
  const calls: Array<{ url: string; body: string | null; auth: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: (init?.body as string) ?? null, auth: (init?.headers as Record<string, string>)?.authorization ?? null });
    if (url === STS_URL) return opts.refuseSts ? new Response('{"error":"invalid_grant","error_description":"The attribute condition was not met."}', { status: 400 }) : Response.json({ access_token: "federated", token_type: "Bearer" });
    if (url.endsWith(":access")) return opts.refuseSecret ? new Response('{"error":{"code":403}}', { status: 403 }) : Response.json({ payload: { data: Buffer.from("k1,k2,k3").toString("base64") } });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("the enclave's secret", () => {
  test("reads the keys through the image's attestation: the launcher's token, exchanged at the token service, then Secret Manager", async () => {
    const g = google();
    const audiences: string[] = [];
    const value = await enclaveSecret({ provider, secret, fetchImpl: g.fetchImpl, launcherToken: async (aud) => (audiences.push(aud), "attestation-jwt") });
    expect(value).toBe("k1,k2,k3");
    expect(audiences).toEqual([STS_AUDIENCE]);
    const sts = JSON.parse(g.calls[0]!.body!);
    expect(sts).toMatchObject({ audience: provider, subjectToken: "attestation-jwt", subjectTokenType: "urn:ietf:params:oauth:token-type:jwt" });
    expect(g.calls[1]!.url).toBe(`https://secretmanager.googleapis.com/v1/${secret}:access`);
    expect(g.calls[1]!.auth).toBe("Bearer federated");
  });

  test("an image the provider does not trust, or one the secret is not granted to, gets nothing, and the errors never carry a token", async () => {
    const refusedSts = google({ refuseSts: true });
    await expect(enclaveSecret({ provider, secret, fetchImpl: refusedSts.fetchImpl, launcherToken: async () => "attestation-jwt" })).rejects.toThrow("refused the attestation (400)");
    const refusedSecret = google({ refuseSecret: true });
    const e = await enclaveSecret({ provider, secret, fetchImpl: refusedSecret.fetchImpl, launcherToken: async () => "attestation-jwt" }).catch((x: Error) => x);
    expect((e as Error).message).toContain("Secret Manager refused this image (403)");
    expect((e as Error).message).not.toContain("federated");
    // Settings that are not a provider or a secret version are refused before anything is asked.
    await expect(enclaveSecret({ provider: "https://evil.example", secret, launcherToken: async () => "t" })).rejects.toThrow("not a workload identity provider");
    await expect(enclaveSecret({ provider, secret: "projects/x/secrets/y", launcherToken: async () => "t" })).rejects.toThrow("not a Secret Manager version");
  });
});
