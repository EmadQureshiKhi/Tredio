// Builds and sends each planned action: one transaction per action, at most `concurrency` at a
// time, never the same key twice at once, and a failing key waits longer after each failure.
import { type Address, generateKeyPairSigner, type KeyPairSigner, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { getCreateAccountInstruction } from "@solana-program/system";
import { MARKET_SPACE, pdas, send, tredio, TREDIO_PROGRAM_ADDRESS, TxError, withCountMarker } from "@tredio/sdk";
import type { Action } from "./plan";

type Ix = Parameters<typeof send>[2][number];

/** Every field an action may carry; each kind uses its own subset (see plan.ts). */
interface Args {
  position: Address;
  account: Address;
  trendNumber: number;
  rentPayer: Address;
  series: Address;
  seriesId: bigint;
  curve: Address;
  market: Address;
  slot: number;
  number: number;
  window: number;
  side: number;
  dir: number;
  seq: bigint;
}

export interface Outcome {
  key: string;
  kind: string;
  ok: boolean;
  tx?: string;
  error?: string;
  at: number;
}

export class Executor {
  private inFlight = new Set<string>();
  private failures = new Map<string, { count: number; until: number }>();
  private surfacers = new Map<number, Address>();
  recent: Outcome[] = [];
  sent = 0;
  failed = 0;

  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly keeper: KeyPairSigner,
    private readonly keeperAccount: Address,
    private readonly registry: Address,
    private readonly concurrency = 3,
    private readonly log: (f: Record<string, unknown>, m: string) => void = () => {},
  ) {}

  private async surfacer(number: number): Promise<Address> {
    const hit = this.surfacers.get(number);
    if (hit) return hit;
    const t = await tredio.fetchTrend(this.rpc, await pdas.trend(number));
    this.surfacers.set(number, t.data.surfacer);
    return t.data.surfacer;
  }

  async build(a: Action): Promise<Ix[]> {
    const g = a.args as unknown as Args;
    const registry = this.registry;
    const payer = this.keeper;
    switch (a.kind) {
      // Each names the position's count marker: once the pool is extended, a position filled before its
      // aggregates began cannot close without it (and any other ignores it).
      case "liquidate":
        return [await withCountMarker(await tredio.getLiquidateInstructionAsync({ registry, market: await pdas.perpMarket(g.trendNumber), account: g.account, position: g.position, liquidator: this.keeperAccount, rentPayer: g.rentPayer }), g.position)];
      case "executePerp":
      case "settleRetired": {
        const input = { registry, market: await pdas.perpMarket(g.trendNumber), trend: await pdas.trend(g.trendNumber), earner: await pdas.earner(await this.surfacer(g.trendNumber)), account: g.account, position: g.position, rentPayer: g.rentPayer, payer };
        return [await withCountMarker(a.kind === "executePerp" ? await tredio.getExecutePerpInstructionAsync(input) : await tredio.getSettleRetiredInstructionAsync(input), g.position)];
      }
      case "registerPosition":
        return [await tredio.getRegisterPositionInstructionAsync({ market: await pdas.perpMarket(g.trendNumber), position: g.position, payer })];
      case "reconcilePerps":
        return [await tredio.getReconcilePerpsInstructionAsync({ registry, market: await pdas.perpMarket(g.number), slot: g.slot })];
      case "settleSeries":
        return [await tredio.getSettleSeriesInstructionAsync({ registry, series: g.series })];
      case "graduate":
        return [await tredio.getGraduateInstructionAsync({ registry, curve: g.curve })];
      case "retire":
        return [await tredio.getPokeLifecycleInstructionAsync({ registry, slot: g.slot, number: g.number })];
      case "openSeries": {
        const cfg = await tredio.fetchConfig(this.rpc, await pdas.config());
        const id = cfg.data.nextSeries;
        return [await tredio.getOpenSeriesInstructionAsync({ registry, series: await pdas.series(id), upMint: await pdas.upMint(id), downMint: await pdas.downMint(id), payer, slot: g.slot, trendNumber: g.number, window: BigInt(g.window) })];
      }
      case "initMarket": {
        const market = await generateKeyPairSigner();
        const lamports = await this.rpc.getMinimumBalanceForRentExemption(MARKET_SPACE).send();
        return [getCreateAccountInstruction({ payer, newAccount: market, lamports, space: MARKET_SPACE, programAddress: TREDIO_PROGRAM_ADDRESS }), tredio.getInitMarketInstruction({ series: g.series, market: market.address, payer })];
      }
      case "createCurve":
        return [await tredio.getCreateCurveInstructionAsync({ registry, payer, slot: g.slot, trendNumber: g.number })];
      case "pokePerp":
        return [await tredio.getPokePerpInstructionAsync({ registry, market: g.market, slot: g.slot })];
      case "cancelExpired":
        return [await tredio.getCancelExpiredInstructionAsync({ series: g.series, market: g.market, max: 60 })];
      case "sweepFees":
        return [await tredio.getSweepFeesInstructionAsync({ series: g.series, market: g.market })];
      case "collect":
        return [tredio.getCollectInstruction({ series: g.series, market: g.market, account: g.account, position: await pdas.position(g.account, g.seriesId), payer })];
      case "closeMarket":
        return [tredio.getCloseMarketInstruction({ series: g.series, market: g.market, rentPayer: g.rentPayer })];
      case "closePosition":
        return [tredio.getClosePositionInstruction({ series: g.series, position: g.position, rentPayer: g.rentPayer })];
      case "pruneOrder":
        return [await tredio.getPruneOrderInstructionAsync({ registry, series: g.series, market: g.market, side: g.side, dir: g.dir, seq: g.seq })];
    }
  }

  /** Sends what is not in flight or backing off; returns when this batch is done. */
  async run(actions: Action[], now = Math.floor(Date.now() / 1000)): Promise<Outcome[]> {
    const ready = actions.filter((a) => !this.inFlight.has(a.key) && (this.failures.get(a.key)?.until ?? 0) <= now);
    const results: Outcome[] = [];
    // Opening a series takes the config's next series id, so opens go one at a time.
    const serial = ready.filter((a) => a.kind === "openSeries");
    const parallel = ready.filter((a) => a.kind !== "openSeries");
    for (let i = 0; i < parallel.length; i += this.concurrency) {
      const batch = parallel.slice(i, i + this.concurrency);
      results.push(...(await Promise.all(batch.map((a) => this.one(a)))));
    }
    for (const a of serial) results.push(await this.one(a));
    this.recent = [...results, ...this.recent].slice(0, 50);
    return results;
  }

  private async one(a: Action): Promise<Outcome> {
    this.inFlight.add(a.key);
    const at = Math.floor(Date.now() / 1000);
    try {
      const sent = await send(this.rpc, this.keeper, await this.build(a), { computeUnits: 400_000 });
      this.failures.delete(a.key);
      this.sent++;
      this.log({ kind: a.kind, key: a.key, reason: a.reason, tx: sent.signature }, "sent");
      return { key: a.key, kind: a.kind, ok: true, tx: sent.signature, at };
    } catch (e) {
      const f = this.failures.get(a.key) ?? { count: 0, until: 0 };
      f.count++;
      f.until = at + Math.min(1_800, 15 * 2 ** f.count);
      this.failures.set(a.key, f);
      this.failed++;
      const logs = e instanceof TxError ? e.logs.filter((l) => l.includes("Error") || l.includes("failed")).slice(-2).join(" | ") : "";
      const error = `${(e as Error).message.slice(0, 160)}${logs ? ` (${logs.slice(0, 200)})` : ""}`;
      this.log({ kind: a.kind, key: a.key, error, retryInSec: f.until - at }, "failed");
      return { key: a.key, kind: a.kind, ok: false, error, at };
    } finally {
      this.inFlight.delete(a.key);
    }
  }
}
