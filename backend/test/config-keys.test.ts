import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";

const base = { DATABASE_URL: "postgres://x", ORACLE_TOKEN: "t".repeat(32), ADMIN_WALLETS: "" };

describe("key settings", () => {
  test("a keypair path of any length is accepted and read, as hosted keys live under /run/secrets", () => {
    const dir = mkdtempSync(join(tmpdir(), "k"));
    const path = join(dir, "t.json");
    writeFileSync(path, "[1,2,3]");
    expect(path.length).toBeLessThan(32 + 40);
    expect(loadConfig({ ...base, ACTIVATION_TICKET_KEY: path }).ACTIVATION_TICKET_KEY).toBe("[1,2,3]");
    expect(() => loadConfig({ ...base, ACTIVATION_TICKET_KEY: "/r/x.json" })).toThrow(/ENOENT|no such file/);
  });
  test("an inline secret still needs 32 characters", () => {
    expect(() => loadConfig({ ...base, SIGNALS_MEMO_KEY: "short" })).toThrow();
  });
});
