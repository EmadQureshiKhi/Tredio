import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_POLICY, parsePolicy, PolicyRefusal, policyJson, SpendGuard, SpendLedger } from "../src/policy";

const dir = () => mkdtempSync(join(tmpdir(), "tredio-mcp-policy-"));
const policy = parsePolicy({ dailyCapUsdc: "10", tools: { buy_outcome: { maxUsdc: 4 }, mint_sets: { maxUsdc: "5" }, sell_outcome: true, redeem: {} } });

describe("policy", () => {
  test("parses caps and allowlist", () => {
    expect(policy.dailyCap).toBe(10_000_000n);
    expect(policy.tools.buy_outcome!.maxPerCall).toBe(4_000_000n);
    expect(policy.tools.sell_outcome!.maxPerCall).toBeNull();
    const j = policyJson(policy);
    expect(j.dailyCapUsdc).toBe("10");
    expect(j.tools.open_perp).toEqual({ allowed: false });
  });
  test("refuses invalid policies with every problem", () => {
    expect(() => parsePolicy({ dailyCapUsdc: "1", tools: { buy_outcome: true } })).toThrow('needs a "maxUsdc"');
    expect(() => parsePolicy({ dailyCapUsdc: "1", tools: { sell_outcome: { maxUsdc: 1 } } })).toThrow("spends no USDC");
    expect(() => parsePolicy({ dailyCapUsdc: "1", tools: { post_call: true } })).toThrow();
    expect(() => parsePolicy({ dailyCapUsdc: "1.0000001", tools: {} })).toThrow();
  });
  test("no policy allows nothing", () => {
    const g = new SpendGuard(NO_POLICY, new SpendLedger(join(dir(), "l.json")));
    expect(g.check("redeem", 0n).allowed).toBe(false);
  });
  test("per-call cap, daily cap and the ledger", () => {
    const file = join(dir(), "ledger.json");
    const g = new SpendGuard(policy, new SpendLedger(file));
    expect(g.check("buy_outcome", 4_000_001n).reason).toContain("above buy_outcome's cap");
    expect(g.check("open_perp", 1n).reason).toContain("does not allow open_perp");
    const a = g.reserve({ tool: "mint_sets", account: "acct", signer: "key", spend: 5_000_000n, args: {} });
    const b = g.reserve({ tool: "buy_outcome", account: "acct", signer: "key", spend: 4_000_000n, args: {} });
    expect(() => g.reserve({ tool: "buy_outcome", account: "acct", signer: "key", spend: 2_000_000n, args: {} })).toThrow(PolicyRefusal);
    // An IOC buy that filled less frees the rest of its reservation; a failed one frees all of it.
    g.settle(b.id, { status: "sent", signature: "sig", spent: 1_000_000n });
    g.settle(a.id, { status: "failed", signature: "sig2" });
    expect(g.summary().spentUsdc).toBe("1");
    expect(g.check("buy_outcome", 4_000_000n).allowed).toBe(true);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<{ signature: string | null; usdc: string }> };
    expect(saved.entries.map((e) => e.usdc)).toEqual(["5", "1"]);
  });
  test("a ledger that does not parse refuses instead of starting over", () => {
    const file = join(dir(), "ledger.json");
    writeFileSync(file, "{oops");
    const g = new SpendGuard(policy, new SpendLedger(file));
    expect(() => g.reserve({ tool: "mint_sets", account: "a", signer: "k", spend: 1n, args: {} })).toThrow("not valid JSON");
  });
});
