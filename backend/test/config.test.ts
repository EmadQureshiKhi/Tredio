import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oracleReadings } from "../src/api/app";
import { loadConfig, readSecret } from "../src/config";
import { loadDeployment } from "../src/deployment";

const base = { DATABASE_URL: "postgres://unused", ORACLE_TOKEN: "t".repeat(32) };

/** One switch, SOLANA_CLUSTER, picks the deployment; mainnet needs the ticket key. #mainnet */
describe("config", () => {
  test("devnet by default, from deployments/devnet.json, with Helius keys and admin wallets as given", () => {
    const c = loadConfig({ ...base, HELIUS_API_KEYS: " a , b ", ADMIN_WALLETS: "FLmgpNmij9jAGNDzSGZnK7nCTqBwdZqNtBJkBMwiufu5" });
    expect(c.cluster).toBe("devnet");
    expect(c.deployment.programs.tredio).toBe(loadDeployment("devnet").programs.tredio);
    expect(c.HELIUS_API_KEYS).toEqual(["a", "b"]);
    expect([...c.ADMIN_WALLETS] as string[]).toEqual(["FLmgpNmij9jAGNDzSGZnK7nCTqBwdZqNtBJkBMwiufu5"]);
    expect(() => loadConfig({ ...base, ADMIN_WALLETS: "flmgpnmij9jaGNDzSGZnK7nCTqBwdZqNtBJkBMwiufu5x" })).toThrow();
  });

  test("mainnet needs the activation ticket key, since its sponsor opens accounts only with a ticket", () => {
    const deployment = (cluster: string) => ({ ...loadDeployment("devnet"), cluster, network: cluster }) as never;
    expect(() => loadConfig({ ...base, SOLANA_CLUSTER: "mainnet" }, deployment)).toThrow(/ACTIVATION_TICKET_KEY/);
    expect(loadConfig({ ...base, SOLANA_CLUSTER: "mainnet", ACTIVATION_TICKET_KEY: "x".repeat(64) }, deployment).cluster).toBe("mainnet");
  });

  test("secrets may be a keypair file's path, read at start, or the secret itself", () => {
    const dir = mkdtempSync(join(tmpdir(), "tredio-config-"));
    const file = join(dir, "ticket.json");
    writeFileSync(file, `${JSON.stringify(Array.from({ length: 64 }, (_, i) => i))}\n`);
    expect(readSecret(file)).toBe(JSON.stringify(Array.from({ length: 64 }, (_, i) => i)));
    expect(readSecret("4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw")).toBe("4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw");
    expect(loadConfig({ ...base, ACTIVATION_TICKET_KEY: file }).ACTIVATION_TICKET_KEY).toBe(readSecret(file));
  });
});

describe("readings for the oracle's signers", () => {
  test("a Wikipedia reading names its article and is stamped at the end of the day it counted", () => {
    const collectedAt = Date.parse("2026-12-02T09:30:00Z") / 1000;
    const out = oracleReadings({
      wikipedia: { value: 73_306, windowSec: 86_400, observedAt: collectedAt, ref: { article: "Starlink", project: "en.wikipedia", day: "2026-12-01" } },
      gdelt: { value: 12, windowSec: 86_400, observedAt: collectedAt },
    }) as Record<string, { value: number; windowSec: number; observedAt: number; ref?: { article: string; project: string } } | null>;
    const w = out.wikipedia!;
    expect(w.ref).toEqual({ article: "Starlink", project: "en.wikipedia" });
    // The signer re-checks the UTC day holding observedAt - 1 (apps/oracle/src/proposal.ts).
    expect(new Date((w.observedAt - 1) * 1000).toISOString().slice(0, 10)).toBe("2026-12-01");
    // Within the method's 48 h limit for Wikipedia, even on the fallback day before.
    expect(collectedAt - w.observedAt).toBeLessThan(172_800);
    expect(out.gdelt).toEqual({ value: 12, windowSec: 86_400, observedAt: collectedAt });
    expect(out.elfa).toBeNull();
  });
});
