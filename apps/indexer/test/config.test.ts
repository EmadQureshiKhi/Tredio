import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import { deploymentsPath, followedPrograms, loadDeployment } from "../src/deployments";
import { redactor } from "../src/log";
import { FAUCET, TREDIO } from "./fixtures";

const base = { DATABASE_URL: "postgres://localhost/x" };

describe("configuration", () => {
  test("defaults", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({ SOLANA_CLUSTER: "devnet", INDEXER_SCHEMA: "indexer", PORT: 4700, POLL_MS: 2000, heliusKeys: [] });
    expect(c.START_SLOT).toBeUndefined();
  });

  test("keys are split, trimmed and deduplicated; empty values count as unset", () => {
    const c = loadConfig({ ...base, HELIUS_API_KEYS: " aaaa-1111 , bbbb-2222,aaaa-1111,", START_SLOT: "", POLL_MS: "" });
    expect(c.heliusKeys).toEqual(["aaaa-1111", "bbbb-2222"]);
    expect(c.POLL_MS).toBe(2000);
  });

  test("refusals", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...base, SOLANA_CLUSTER: "local" })).toThrow(/SOLANA_CLUSTER/);
    expect(() => loadConfig({ ...base, INDEXER_SCHEMA: "Indexer;drop" })).toThrow(/INDEXER_SCHEMA/);
    expect(() => loadConfig({ ...base, START_SIGNATURE: "0xabc" })).toThrow(/START_SIGNATURE/);
    expect(() => loadConfig({ ...base, START_SLOT: "5", START_SIGNATURE: "5".repeat(88) })).toThrow(/not both/);
  });

  test("the devnet deployment names both programs", () => {
    const d = loadDeployment(deploymentsPath("devnet"));
    expect(followedPrograms(d)).toEqual([
      { name: "tredio", id: TREDIO },
      { name: "faucet", id: FAUCET },
    ]);
  });
});

describe("redaction", () => {
  test("query keys and configured keys never reach a log line", () => {
    const r = redactor(["secret-key-123456"]);
    expect(r("fetch https://devnet.helius-rpc.com/?api-key=abcdef-123 failed")).toBe("fetch https://devnet.helius-rpc.com/?api-key=*** failed");
    expect(r('{"error":"bad key secret-key-123456"}')).toBe('{"error":"bad key ***"}');
  });
});
