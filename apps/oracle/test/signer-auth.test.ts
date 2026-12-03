import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createKeyPairSignerFromPrivateKeyBytes } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { COORDINATOR_HEADERS, coordinatorMessage } from "@tredio/sdk";

// The signer server as the enclave and the hosts run it: a key made in memory, and the coordinator's
// public key as the only way in (a token set beside it opens nothing).
const coordinatorSeed = ed25519.utils.randomSecretKey();
const TOKEN = "a-shared-token-long-enough-to-pass";
const port = 4690 + Math.floor(Math.random() * 100);
let proc: ReturnType<typeof Bun.spawn>;
let coordinator: Awaited<ReturnType<typeof createKeyPairSignerFromPrivateKeyBytes>>;

beforeAll(async () => {
  coordinator = await createKeyPairSignerFromPrivateKeyBytes(coordinatorSeed);
  proc = Bun.spawn(["bun", "src/signer-server.ts"], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, PORT: String(port), SIGNER_KEY: "generate", COORDINATOR_KEY: coordinator.address, SIGNER_TOKEN: TOKEN, SIGNER_KEYPAIR: "", RPC_URLS: "http://127.0.0.1:9" },
    stdout: "ignore",
    stderr: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    if (await fetch(`http://127.0.0.1:${port}/live`).then((r) => r.ok, () => false)) return;
    await Bun.sleep(100);
  }
  throw new Error("signer did not start");
});
afterAll(() => proc?.kill());

const sign = (body: string, ts: number, seed = coordinatorSeed) => Buffer.from(ed25519.sign(coordinatorMessage(ts, body), seed)).toString("base64");
const post = (body: string, headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}/v1/sign`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

describe("a signer that answers only to the coordinator's key", () => {
  test("its key lives in memory and it says so", async () => {
    const h = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { key: string; address: string; coordinatorKey: string };
    expect(h.key).toBe("memory");
    expect(h.address.length).toBeGreaterThan(30);
    expect(h.coordinatorKey).toBe(coordinator.address);
  });

  test("an unsigned request, a wrong key, a stale timestamp and an altered body are refused", async () => {
    const body = JSON.stringify({ kind: "report", bytes: "AA==", items: [] });
    const now = Math.floor(Date.now() / 1000);
    expect((await post(body, {})).status).toBe(401);
    expect((await post(body, { authorization: "Bearer anything-long-enough" })).status).toBe(401);
    expect((await post(body, { [COORDINATOR_HEADERS.signature]: sign(body, now, ed25519.utils.randomSecretKey()), [COORDINATOR_HEADERS.timestamp]: String(now) })).status).toBe(401);
    expect((await post(body, { [COORDINATOR_HEADERS.signature]: sign(body, now - 600), [COORDINATOR_HEADERS.timestamp]: String(now - 600) })).status).toBe(401);
    expect((await post(`${body} `, { [COORDINATOR_HEADERS.signature]: sign(body, now), [COORDINATOR_HEADERS.timestamp]: String(now) })).status).toBe(401);
  });

  test("the shared token alone opens nothing while a coordinator key is set", async () => {
    const body = JSON.stringify({ kind: "report" });
    expect((await post(body, { authorization: `Bearer ${TOKEN}` })).status).toBe(401);
    const h = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { auth: string };
    expect(h.auth).toBe("coordinator signature");
  });

  test("a body past 512 KB is refused, signed or not", async () => {
    const body = JSON.stringify({ kind: "report", pad: "x".repeat(600 * 1024) });
    const now = Math.floor(Date.now() / 1000);
    const res = await post(body, { [COORDINATOR_HEADERS.signature]: sign(body, now), [COORDINATOR_HEADERS.timestamp]: String(now) });
    expect([413, 400]).toContain(res.status);
    expect(res.status).not.toBe(200);
  });

  test("the coordinator's signed request gets past the door (and only then is the proposal checked)", async () => {
    const body = JSON.stringify({ kind: "report" });
    const now = Math.floor(Date.now() / 1000);
    expect((await post(body, { [COORDINATOR_HEADERS.signature]: sign(body, now), [COORDINATOR_HEADERS.timestamp]: String(now) })).status).toBe(400);
  });

  test("outside an enclave there is no attestation", async () => {
    expect((await fetch(`http://127.0.0.1:${port}/attestation?nonce=abcdefghijkl`)).status).toBe(404);
  });
});
