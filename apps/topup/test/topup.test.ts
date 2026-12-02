import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { burnPerDay, DAY_MS, freshMemory, plan } from "../src/plan";
import { format, lamports, parseTargets, SOL } from "../src/targets";
import { type Chain, TopUp } from "../src/topup";

const KEEPER = "EAUGhnQ8m5yBxnfGcRzVwmGW3Bk5ZXzAAFaV6dk5HdBR";
const SPONSOR = "8Y6p2uH9xXhW3yXyQm9ZsQ6dPw6U1Xkz1zWQd8rS9QvU";
const TREASURY = "FLmgpNmij9jAGNDzSGZnK7nCTqBwdZqNtBJkBMwiufu5";

describe("targets", () => {
  test("parse name=address@min/target in SOL", () => {
    const [a] = parseTargets(`keeper=${KEEPER}@0.5/2`);
    expect(a).toEqual({ name: "keeper", address: KEEPER, min: SOL / 2n, target: 2n * SOL });
    expect(() => parseTargets(`k=${KEEPER}@2/1`)).toThrow(/above the minimum/);
    expect(() => parseTargets("k=not-an-address@1/2")).toThrow(/bad target/);
    expect(() => parseTargets(`k=${KEEPER}@1/2,k=${SPONSOR}@1/2`)).toThrow(/distinct/);
    expect(lamports("0.000000001")).toBe(1n);
    expect(format(1_234_500_000n)).toBe("1.2345");
    expect(format(2n * SOL)).toBe("2");
  });
});

describe("plan", () => {
  const [keeper, sponsor] = parseTargets(`keeper=${KEEPER}@1/3,sponsor=${SPONSOR}@1/2`);
  const o = { cooldownMs: 600_000, dailyCap: () => 10n * SOL, spendable: 2n * SOL };

  test("refills below the minimum to the target, by priority, within what the treasury can spend", () => {
    const d = plan([keeper!, sponsor!], new Map([["keeper", 0n], ["sponsor", 0n]]), new Map(), 0, o);
    expect(d.map((x) => [x.target.name, x.amount, x.skip])).toEqual([
      ["keeper", 0n, "the treasury cannot afford it"],
      ["sponsor", 2n * SOL, null],
    ]);
  });

  test("respects cooldowns, backoff and the daily cap", () => {
    const m = freshMemory();
    m.lastTransfer = { at: 0, amount: "1", hash: null, status: "sent" };
    const big = { ...o, spendable: 100n * SOL };
    expect(plan([keeper!], new Map([["keeper", 0n]]), new Map([["keeper", m]]), 1000, big)[0]!.skip).toBe("cooling down");
    const capped = { ...freshMemory(), sent: [{ at: 0, amount: (10n * SOL).toString() }] };
    expect(plan([keeper!], new Map([["keeper", 0n]]), new Map([["keeper", capped]]), 700_000, big)[0]!.skip).toBe("daily cap reached");
    expect(plan([keeper!], new Map([["keeper", 0n]]), new Map([["keeper", { ...freshMemory(), retryAt: 5000 }]]), 1000, big)[0]!.skip).toBe("backing off after a failure");
  });
});

test("burn per day counts refills, and waits for six hours of samples", () => {
  const short = { ...freshMemory(), samples: [{ at: 0, balance: "5" }, { at: 3_600_000, balance: "4" }] };
  expect(burnPerDay(short, 3_600_000)).toBeNull();
  const m = { ...freshMemory(), samples: [{ at: 0, balance: (5n * SOL).toString() }, { at: DAY_MS / 2, balance: (4n * SOL).toString() }], sent: [{ at: DAY_MS / 4, amount: (1n * SOL).toString() }] };
  expect(burnPerDay(m, DAY_MS / 2)).toBe(4n * SOL);
});

describe("a check against a fake chain", () => {
  function setup(balances: Record<string, bigint>, fail = false) {
    const sent: Array<[string, bigint]> = [];
    const chain: Chain = {
      balance: async (a) => balances[a] ?? 0n,
      transfer: async (to, amount) => {
        if (fail) throw new Error("blockhash expired");
        sent.push([to, amount]);
        balances[to] = (balances[to] ?? 0n) + amount;
        return `sig-${sent.length}`;
      },
    };
    let saved: Record<string, unknown> = {};
    const t = new TopUp(chain, TREASURY as Address, parseTargets(`keeper=${KEEPER}@0.5/2,sponsor=${SPONSOR}@1/3`), { floor: SOL, low: 3n * SOL, cooldownMs: 600_000, dailyCap: 5n * SOL, dryRun: false }, { load: () => ({}), save: (m) => (saved = m) }, () => {});
    return { t, sent, saved: () => saved };
  }

  test("sends each refill once, then leaves funded keys alone", async () => {
    const { t, sent } = setup({ [TREASURY]: 10n * SOL, [KEEPER]: SOL / 10n, [SPONSOR]: 2n * SOL });
    await t.check();
    expect(sent).toEqual([[KEEPER, 19n * (SOL / 10n)]]);
    const r = t.report();
    expect(r.targets.map((x) => [x.name, x.state])).toEqual([["keeper", "refilling"], ["sponsor", "ok"]]);
    expect(r.treasury.low).toBe(false);
    await t.check();
    expect(sent.length).toBe(1);
  });

  test("a failed transfer backs off and does not count against the cap", async () => {
    const { t, sent, saved } = setup({ [TREASURY]: 10n * SOL, [KEEPER]: 0n, [SPONSOR]: 2n * SOL }, true);
    await t.check();
    expect(sent).toEqual([]);
    const m = (saved() as Record<string, { sent: unknown[]; failures: number }>).keeper!;
    expect(m.sent).toEqual([]);
    expect(m.failures).toBe(1);
    expect(t.report().targets[0]!.lastError).toBe("the last refill failed");
  });

  test("never spends below the treasury's floor", async () => {
    const { t, sent } = setup({ [TREASURY]: SOL + SOL / 2n, [KEEPER]: 0n, [SPONSOR]: 0n });
    await t.check();
    expect(sent).toEqual([]);
    expect(t.report().treasury.low).toBe(true);
  });
});
