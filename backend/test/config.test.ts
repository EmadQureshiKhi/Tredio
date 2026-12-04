import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oracleReadings } from "../src/api/app";
import { loadConfig, readSecret } from "../src/config";
import { loadDeployment } from "../src/deployment";
import { SOURCE_MAX_AGE_SEC } from "@tredio/sdk";
import { fallbackBudgets, OVERHEAD_BYTES_PER_REQUEST } from "../src/sources/proxy-pool";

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

  test("GDELT refreshes well within its 12-hour reading life, and its share of the fallback budget lasts the month", () => {
    const c = loadConfig(base);
    expect(c.GDELT_REFRESH_SEC).toBe(14_400);
    expect(c.GDELT_CANDIDATE_REFRESH_SEC).toBe(28_800);
    expect(c.GDELT_CANDIDATE_REFRESH_SEC).toBeLessThan(SOURCE_MAX_AGE_SEC.gdelt);
    expect(c.PROXY_FALLBACK_MB_PER_MONTH).toBe(300);
    expect(c.PROXY_FALLBACK_GDELT_SHARE).toBe(0.5);
    expect(() => loadConfig({ ...base, PROXY_FALLBACK_GDELT_SHARE: "1.5" })).toThrow();
    // Even with every GDELT request through the routes, 24 live trends and 40 candidates fit GDELT's
    // 150 MB: a day's timeline is about 6 KB, plus the request's overhead.
    const budgets = fallbackBudgets(c.PROXY_FALLBACK_MB_PER_MONTH * 1024 * 1024, c.PROXY_FALLBACK_GDELT_SHARE);
    const perDay = 24 * (86_400 / c.GDELT_REFRESH_SEC) + 40 * (86_400 / c.GDELT_CANDIDATE_REFRESH_SEC);
    expect(perDay * (OVERHEAD_BYTES_PER_REQUEST + 6 * 1024) * 31).toBeLessThan(budgets.gdelt);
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
      bluesky: { value: 40, windowSec: 86_400, observedAt: collectedAt, ref: { keywords: ["Starlink"], from: collectedAt - 86_400, to: collectedAt } },
    }) as Record<string, { value: number; windowSec: number; observedAt: number; ref?: Record<string, unknown> } | null>;
    const w = out.wikipedia!;
    // The signer counts the views of that article on the UTC day [from, to) again (apps/oracle/src/verify.ts).
    const day = Date.parse("2026-12-01T00:00:00Z") / 1000;
    expect(w.ref).toEqual({ article: "Starlink", project: "en.wikipedia", from: day, to: day + 86_400 });
    expect(w.observedAt).toBe(day + 86_400);
    // Within the method's 48 h limit for Wikipedia, even on the fallback day before.
    expect(collectedAt - w.observedAt).toBeLessThan(172_800);
    // A reading stored before refs were recorded goes without one; the signers count it as unverified.
    expect(out.gdelt).toEqual({ value: 12, windowSec: 86_400, observedAt: collectedAt });
    // Every other reading carries its keywords and its exact window.
    expect(out.bluesky!.ref).toEqual({ keywords: ["Starlink"], from: collectedAt - 86_400, to: collectedAt });
    expect(out.lunarcrush).toBeNull();
  });
});
