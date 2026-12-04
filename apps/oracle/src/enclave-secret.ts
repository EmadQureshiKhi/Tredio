// A secret released only to this exact enclave image. The enclave publishes its whole environment in
// its attestation, so a secret cannot be handed to it there. Instead it asks Confidential Space's
// launcher for a token that attests the running image, exchanges that token at Google's Security
// Token Service through a Workload Identity provider that trusts only production Confidential Space
// attestations, and reads the secret from Secret Manager, whose access is granted to the image's
// digest alone (principalSet .../attribute.image_digest/<digest>). Another image, the same code
// built again, or anyone holding the VM gets nothing.
//
// The secret's name and the provider are public settings baked into the image; the secret's value
// never touches a disk or a log (the TLS key alone is written, to memory-backed storage, for Caddy:
// enclave-tls.ts). The LunarCrush keys are read again every hour (keepReading), so a key added to the
// secret is used without a reboot.

export const LAUNCHER_SOCKET = "/run/container_launcher/teeserver.sock";
export const STS_URL = "https://sts.googleapis.com/v1/token";
export const STS_AUDIENCE = "https://sts.googleapis.com";
export const SECRET_MANAGER = "https://secretmanager.googleapis.com/v1";

export interface EnclaveSecretOptions {
  /** `//iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`. */
  provider: string;
  /** `projects/<project>/secrets/<name>/versions/<version>`. */
  secret: string;
  fetchImpl?: typeof fetch;
  /** The launcher's attestation token for `audience` (Confidential Space's socket by default). */
  launcherToken?: (audience: string) => Promise<string>;
  timeoutMs?: number;
}

/** A token from Confidential Space's launcher attesting the running image, for `audience`. */
export async function launcherToken(audience: string): Promise<string> {
  const res = await fetch("http://localhost/v1/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ audience, token_type: "OIDC" }),
    unix: LAUNCHER_SOCKET,
  } as RequestInit);
  if (!res.ok) throw new Error(`the launcher answered ${res.status}`);
  return (await res.text()).trim();
}

export interface KeepReadingOptions {
  read: () => Promise<string>;
  onValue: (value: string) => void;
  onError: (error: Error, retryInMs: number) => void;
  /** After a read, the next one: an hour by default, so a key added to the secret is used without a reboot. */
  everyMs?: number;
  /** After a failure: from a minute, doubling up to half an hour. */
  firstRetryMs?: number;
  maxRetryMs?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
}

/** Reads a secret now and again every `everyMs`, retrying failures on a doubling backoff. Returns a stop function. */
export function keepReading(o: KeepReadingOptions): () => void {
  const every = o.everyMs ?? 3_600_000;
  const first = o.firstRetryMs ?? 60_000;
  const max = o.maxRetryMs ?? 1_800_000;
  const schedule = o.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  let stopped = false;
  let delay = first;
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      o.onValue(await o.read());
      delay = first;
      schedule(() => void tick(), every);
    } catch (e) {
      o.onError(e instanceof Error ? e : new Error(String(e)), delay);
      schedule(() => void tick(), delay);
      delay = Math.min(delay * 2, max);
    }
  };
  void tick();
  return () => {
    stopped = true;
  };
}

/** The secret's value, read through the attestation of the image this runs in. */
export async function enclaveSecret(o: EnclaveSecretOptions): Promise<string> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const timeout = () => AbortSignal.timeout(o.timeoutMs ?? 15_000);
  if (!/^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/.test(o.provider)) throw new Error("enclave secret: the provider is not a workload identity provider");
  if (!/^projects\/[a-z0-9-]+\/secrets\/[A-Za-z0-9_-]+\/versions\/(latest|\d+)$/.test(o.secret)) throw new Error("enclave secret: the secret is not a Secret Manager version");
  const subject = await (o.launcherToken ?? launcherToken)(STS_AUDIENCE);
  const sts = await fetchImpl(STS_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      audience: o.provider,
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
      scope: "https://www.googleapis.com/auth/cloud-platform",
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
      subjectToken: subject,
    }),
    signal: timeout(),
  });
  if (!sts.ok) throw new Error(`the token service refused the attestation (${sts.status}): ${(await sts.text()).slice(0, 160)}`);
  const access = ((await sts.json()) as { access_token?: unknown }).access_token;
  if (typeof access !== "string" || !access) throw new Error("the token service answered without a token");
  const res = await fetchImpl(`${SECRET_MANAGER}/${o.secret}:access`, { headers: { authorization: `Bearer ${access}` }, signal: timeout() });
  if (!res.ok) throw new Error(`Secret Manager refused this image (${res.status}): ${(await res.text()).slice(0, 160)}`);
  const data = ((await res.json()) as { payload?: { data?: unknown } }).payload?.data;
  if (typeof data !== "string") throw new Error("Secret Manager answered without a payload");
  return Buffer.from(data, "base64").toString("utf8");
}
