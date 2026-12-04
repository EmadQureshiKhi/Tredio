import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { getAddressDecoder } from "@solana/kit";

// A signer host as Docker runs it: STATE_DIR on a volume, stopped with SIGTERM and started again.
const dir = mkdtempSync(join(tmpdir(), "signer-restart-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const coordinator = getAddressDecoder().decode(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));

async function start(env: Record<string, string>) {
  const port = 4800 + Math.floor(Math.random() * 100);
  const proc = Bun.spawn(["bun", "src/signer-server.ts"], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, PORT: String(port), SIGNER_KEY: "generate", COORDINATOR_KEY: coordinator, SIGNER_KEYPAIR: "", RPC_URLS: "http://127.0.0.1:9", ...env },
    stdout: "ignore",
    stderr: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    if (await fetch(`http://127.0.0.1:${port}/live`).then((r) => r.ok, () => false)) return { proc, port };
    await Bun.sleep(100);
  }
  proc.kill();
  throw new Error("signer did not start");
}

describe("a signer host across a restart", () => {
  test("saves its counts to STATE_DIR when stopped and finds them at start; a damaged file is set aside", async () => {
    const a = await start({ STATE_DIR: dir });
    const health = (await (await fetch(`http://127.0.0.1:${a.port}/health`)).json()) as { state: { dir: string; countsProblem: string | null }; verification: { sources: Record<string, unknown> } };
    expect(health.state.dir).toBe(dir);
    expect(health.state.countsProblem).toBe("missing");
    expect(Object.keys(health.verification.sources).sort()).toEqual(["bluesky", "gdelt", "hn", "lunarcrush", "wikipedia"]);
    a.proc.kill("SIGTERM");
    await a.proc.exited;
    const saved = JSON.parse(readFileSync(join(dir, "counts.json"), "utf8"));
    expect(saved).toMatchObject({ v: 1, counts: [] });
    const b = await start({ STATE_DIR: dir });
    const again = (await (await fetch(`http://127.0.0.1:${b.port}/health`)).json()) as { state: { countsProblem: string | null } };
    expect(again.state.countsProblem).toBe("nothing to restore");
    b.proc.kill("SIGTERM");
    await b.proc.exited;
    writeFileSync(join(dir, "counts.json"), "{ not json");
    const c = await start({ STATE_DIR: dir });
    const damaged = (await (await fetch(`http://127.0.0.1:${c.port}/health`)).json()) as { ok: boolean; state: { countsProblem: string | null } };
    expect(damaged.ok).toBe(true);
    expect(damaged.state.countsProblem).toContain("unreadable");
    c.proc.kill("SIGTERM");
    await c.proc.exited;
  });
});
