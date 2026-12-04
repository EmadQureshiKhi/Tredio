import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepReading } from "../src/enclave-secret";
import { fetchTls, parseTlsBundle, writeTls } from "../src/enclave-tls";

const dir = mkdtempSync(join(tmpdir(), "enclave-tls-"));
let cert = "";
let key = "";
let otherKey = "";

/** A throwaway self-signed certificate for signer-test.example, made with the openssl command line for this test only. */
function makeCert(name: string, days = 2): { cert: string; key: string } {
  const keyFile = join(dir, `${name}.key`);
  const certFile = join(dir, `${name}.crt`);
  const r = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", String(days), "-subj", "/CN=signer-test.example", "-addext", "subjectAltName=DNS:*.test.example,DNS:signer-test.example"]);
  if (r.exitCode !== 0) throw new Error(`openssl failed: ${r.stderr.toString()}`);
  return { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") };
}

/** The certificate tests need the openssl command line (every CI runner and developer machine here has it). */
const hasOpenssl = Bun.which("openssl") !== null;
beforeAll(() => {
  if (!hasOpenssl) return;
  ({ cert, key } = makeCert("a"));
  otherKey = makeCert("b").key;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!hasOpenssl)("the enclave's TLS certificate from Secret Manager", () => {
  test("one PEM text: the chain and the key in either order, the key matching the first certificate, covering the host", () => {
    for (const text of [`${cert}${key}`, `${key}\n${cert}`]) {
      const t = parseTlsBundle(text, "signer-6.test.example");
      expect(t.subject).toBe("CN=signer-test.example");
      expect(t.cert).toContain("BEGIN CERTIFICATE");
      expect(t.cert).not.toContain("PRIVATE KEY");
      expect(t.key).toContain("PRIVATE KEY");
    }
  });

  test("refuses a bundle without a key, with a key of another certificate, for another host, or expired; the errors never carry the key", () => {
    expect(() => parseTlsBundle(cert)).toThrow("exactly one private key (found 0)");
    expect(() => parseTlsBundle(key)).toThrow("holds no certificate");
    expect(() => parseTlsBundle(`${cert}${key}${otherKey}`)).toThrow("exactly one private key (found 2)");
    const mismatch = (() => {
      try {
        parseTlsBundle(`${cert}${otherKey}`);
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(mismatch).toBe("the TLS secret's private key does not belong to its first certificate");
    expect(mismatch).not.toContain("BEGIN");
    expect(() => parseTlsBundle(`${cert}${key}`, "signer-6.tredio.example")).toThrow("does not cover signer-6.tredio.example");
    expect(() => parseTlsBundle(`${cert}${key}`, undefined, Date.now() + 10 * 86_400_000)).toThrow("expired");
  });

  test("written to memory-backed storage with tight permissions, retried with a growing wait while the secret cannot be read", async () => {
    const out = join(dir, "tls");
    const t = parseTlsBundle(`${cert}${key}`);
    const paths = writeTls(out, t);
    expect(statSync(paths.key).mode & 0o777).toBe(0o600);
    expect(statSync(paths.cert).mode & 0o777).toBe(0o600);
    expect(statSync(out).mode & 0o777).toBe(0o700);
    const waits: number[] = [];
    const logs: string[] = [];
    let reads = 0;
    const got = await fetchTls({
      read: async () => {
        reads++;
        if (reads < 4) throw new Error("Secret Manager refused this image (403)");
        return `${cert}${key}`;
      },
      dir: join(dir, "tls2"),
      log: (_f, msg) => logs.push(msg),
      sleep: async (ms) => {
        waits.push(ms);
      },
      firstRetryMs: 30_000,
      maxRetryMs: 100_000,
    });
    expect(got.subject).toBe("CN=signer-test.example");
    expect(waits).toEqual([30_000, 60_000, 100_000]);
    expect(logs.filter((m) => m.includes("not read yet"))).toHaveLength(3);
    expect(readFileSync(join(dir, "tls2", "key.pem"), "utf8")).toBe(t.key);
    await expect(fetchTls({ read: async () => "nothing", dir, log: () => {}, sleep: async () => {}, maxAttempts: 2 })).rejects.toThrow("holds no certificate");
  });
});

describe("the enclave's LunarCrush keys", () => {
  test("read at start and again every hour, retried on a doubling backoff after a failure", async () => {
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    const answers: Array<string | Error> = ["k1,k2", new Error("Secret Manager refused this image (403)"), new Error("again"), "k1,k2,k3"];
    const values: string[] = [];
    const errors: number[] = [];
    keepReading({
      read: async () => {
        const a = answers.shift()!;
        if (a instanceof Error) throw a;
        return a;
      },
      onValue: (v) => values.push(v),
      onError: (_e, retryInMs) => errors.push(retryInMs),
      schedule: (fn, ms) => scheduled.push({ fn, ms }),
    });
    const step = async () => {
      await Bun.sleep(1);
      scheduled.shift()!.fn();
    };
    await Bun.sleep(1);
    expect(values).toEqual(["k1,k2"]);
    expect(scheduled[0]!.ms).toBe(3_600_000);
    await step();
    await step();
    await step();
    await Bun.sleep(1);
    expect(errors).toEqual([60_000, 120_000]);
    expect(values).toEqual(["k1,k2", "k1,k2,k3"]);
    expect(scheduled.at(-1)!.ms).toBe(3_600_000);
  });
});
