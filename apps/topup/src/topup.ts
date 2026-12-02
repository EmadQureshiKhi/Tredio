// The fleet refill: each check reads the treasury's and every target's SOL, plans refills (see
// plan.ts) and sends them, one transfer per target, from the treasury key.
import { getTransferSolInstruction } from "@solana-program/system";
import { type Address, address, type KeyPairSigner, lamports as toLamports, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { send } from "@tredio/sdk";
import { burnPerDay, DAY_MS, type Decision, freshMemory, plan, type TargetMemory } from "./plan";
import { format, type Target } from "./targets";

export interface TopUpOptions {
  /** Lamports the treasury never spends below. */
  floor: bigint;
  /** Below this the treasury reports itself low (lamports). */
  low: bigint;
  cooldownMs: number;
  /** The most one target receives in a day (lamports). */
  dailyCap: bigint;
  dryRun: boolean;
}

export interface Persist {
  load(): Record<string, TargetMemory>;
  save(m: Record<string, TargetMemory>): void;
}

/** What the service needs from the chain: a balance read and a transfer. Swapped for a fake in tests. */
export interface Chain {
  balance(address: Address): Promise<bigint>;
  transfer(to: Address, lamports: bigint): Promise<string>;
}

export function solanaChain(rpc: Rpc<SolanaRpcApi>, treasury: KeyPairSigner): Chain {
  return {
    balance: async (a) => (await rpc.getBalance(a, { commitment: "confirmed" }).send()).value,
    transfer: async (to, amount) => (await send(rpc, treasury, [getTransferSolInstruction({ source: treasury, destination: to, amount: toLamports(amount) })], { computeUnits: 5_000 })).signature,
  };
}

/** Samples are kept at most every ten minutes, for two days. */
const SAMPLE_MS = 600_000;

export class TopUp {
  private memory: Map<string, TargetMemory>;
  lastCheck: { at: number; error: string | null } | null = null;
  treasuryBalance: bigint | null = null;
  balances = new Map<string, bigint | null>();
  decisions: Decision[] = [];
  private treasurySamples: Array<{ at: number; balance: string }> = [];

  constructor(
    private readonly chain: Chain,
    readonly treasury: Address,
    readonly targets: readonly Target[],
    private readonly opts: TopUpOptions,
    private readonly store: Persist,
    private readonly log: (fields: Record<string, unknown>, msg: string) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.memory = new Map(Object.entries(store.load()));
  }

  private mem(name: string): TargetMemory {
    let m = this.memory.get(name);
    if (!m) this.memory.set(name, (m = freshMemory()));
    return m;
  }

  async check(): Promise<void> {
    const t0 = this.now();
    try {
      const read = (a: string) => this.chain.balance(address(a)).catch(() => null);
      const [treasury, ...balances] = await Promise.all([read(this.treasury), ...this.targets.map((t) => read(t.address))]);
      this.treasuryBalance = treasury;
      this.balances = new Map(this.targets.map((t, i) => [t.name, balances[i] ?? null]));
      for (const [i, t] of this.targets.entries()) {
        const b = balances[i];
        const m = this.mem(t.name);
        if (b !== null && b !== undefined && (m.samples.length === 0 || t0 - m.samples[m.samples.length - 1]!.at >= SAMPLE_MS)) m.samples.push({ at: t0, balance: b.toString() });
        m.samples = m.samples.filter((s) => t0 - s.at <= 2 * DAY_MS);
        m.sent = m.sent.filter((s) => t0 - s.at <= 2 * DAY_MS);
      }
      if (treasury !== null && (this.treasurySamples.length === 0 || t0 - this.treasurySamples[this.treasurySamples.length - 1]!.at >= SAMPLE_MS)) this.treasurySamples.push({ at: t0, balance: treasury.toString() });
      this.treasurySamples = this.treasurySamples.filter((s) => t0 - s.at <= 2 * DAY_MS);
      const spendable = treasury === null ? 0n : treasury > this.opts.floor ? treasury - this.opts.floor : 0n;
      this.decisions = plan(this.targets, this.balances, this.memory, t0, { cooldownMs: this.opts.cooldownMs, dailyCap: () => this.opts.dailyCap, spendable });
      for (const d of this.decisions) {
        if (d.amount <= 0n || this.opts.dryRun) continue;
        const m = this.mem(d.target.name);
        try {
          // Recorded before the send, so a crash mid-send never refills twice past the cap.
          m.sent.push({ at: this.now(), amount: d.amount.toString() });
          this.store.save(Object.fromEntries(this.memory));
          const signature = await this.chain.transfer(address(d.target.address), d.amount);
          m.lastTransfer = { at: this.now(), amount: d.amount.toString(), hash: signature, status: "sent" };
          m.failures = 0;
          m.retryAt = 0;
          this.log({ target: d.target.name, address: d.target.address, sol: format(d.amount), signature }, "refilled");
        } catch (e) {
          m.sent.pop();
          m.failures++;
          m.retryAt = this.now() + Math.min(60_000 * 2 ** m.failures, 3_600_000);
          m.lastTransfer = { at: this.now(), amount: d.amount.toString(), hash: null, status: "failed" };
          this.log({ target: d.target.name, err: e instanceof Error ? e.message.slice(0, 300) : String(e) }, "refill failed");
        }
      }
      this.store.save(Object.fromEntries(this.memory));
      this.lastCheck = { at: Math.floor(this.now() / 1000), error: null };
    } catch (e) {
      this.lastCheck = { at: Math.floor(this.now() / 1000), error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
    }
  }

  /** The treasury and every target, with burn rates and the treasury's runway. */
  report() {
    const nowMs = this.now();
    const burns = this.targets.map((t) => burnPerDay(this.mem(t.name), nowMs));
    const totalBurn = burns.reduce<bigint | null>((a, b) => (b === null ? a : (a ?? 0n) + b), null);
    const balance = this.treasuryBalance;
    const spendable = balance === null ? null : balance > this.opts.floor ? balance - this.opts.floor : 0n;
    const runwayDays = spendable !== null && totalBurn !== null && totalBurn > 0n ? Number((spendable * 100n) / totalBurn) / 100 : null;
    return {
      treasury: {
        address: this.treasury,
        balance: balance === null ? null : format(balance),
        floor: format(this.opts.floor),
        spendable: spendable === null ? null : format(spendable),
        burnPerDay: totalBurn === null ? null : format(totalBurn),
        runwayDays,
        low: balance !== null && balance < this.opts.low,
      },
      targets: this.targets.map((t, i) => {
        const m = this.mem(t.name);
        const b = this.balances.get(t.name);
        const decision = this.decisions.find((x) => x.target.name === t.name);
        const state = b === null || b === undefined ? "unknown" : m.failures >= 3 ? "failing" : b < t.min ? (decision?.skip ? "waiting" : "refilling") : "ok";
        return {
          name: t.name,
          address: t.address,
          balance: b === null || b === undefined ? null : format(b),
          min: format(t.min),
          target: format(t.target),
          state,
          waitingFor: b !== null && b !== undefined && b < t.min ? (decision?.skip ?? null) : null,
          burnPerDay: burns[i] === null || burns[i] === undefined ? null : format(burns[i]!),
          lastTransfer: m.lastTransfer ? { signature: m.lastTransfer.hash, sol: format(BigInt(m.lastTransfer.amount)), at: Math.floor(m.lastTransfer.at / 1000), status: m.lastTransfer.status } : null,
          lastError: m.failures > 0 ? "the last refill failed" : null,
        };
      }),
    };
  }
}
