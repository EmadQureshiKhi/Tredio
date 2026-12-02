import {
  type Address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  partiallySignTransaction,
  pipe,
  type Rpc,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Signature,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { send as sendWithPayer, TxError } from "@tredio/sdk";
import { redact } from "./config";

/**
 * Sending a session-signed transaction. The sponsor (apps/relayer) is asked first: it pays the fee
 * and the rent of what the transaction creates (a perp position), checks and simulates the
 * transaction, co-signs and sends it. When the sponsor is not configured or refuses for now (its
 * per-signer or overall budgets), the executor's own fee payer sends it instead. Either way the
 * transaction is confirmed here, and a refusal says which program error caused it.
 */

/** Why a transaction did not go through. `code` is the program's error name when one is logged. */
export class ChainError extends Error {
  constructor(
    message: string,
    /** The program's error name (DailyCapReached, SessionExpired, ...), or what else went wrong. */
    readonly code: string,
    /** True when the transaction never reached the chain and the same send may work later. */
    readonly retryable: boolean,
    readonly logs: string[] = [],
    /** The transaction's signature, when it landed and failed. */
    readonly signature: string | null = null,
  ) {
    super(message);
  }
}

/** The program's error name in `logs` (Anchor logs `Error Code: <Name>`), or a seeds mismatch. */
export function errorNameOf(logs: readonly string[]): string | null {
  for (const l of logs) {
    const m = /Error Code: (\w+)/.exec(l);
    if (m) return m[1]!;
  }
  if (logs.some((l) => /already in use/.test(l))) return "AccountInUse";
  return null;
}

/** Logs carried by an error from the RPC (a failed preflight) or from a landed transaction. */
function logsOf(e: unknown): string[] {
  const err = e as { logs?: unknown; context?: { logs?: unknown }; cause?: { context?: { logs?: unknown } } };
  const logs = err?.logs ?? err?.context?.logs ?? err?.cause?.context?.logs;
  return Array.isArray(logs) ? logs.map(String) : [];
}

/** A failure from `send` as a ChainError: deterministic when the program refused, retryable otherwise. */
export function toChainError(e: unknown): ChainError {
  if (e instanceof ChainError) return e;
  const logs = logsOf(e);
  const name = errorNameOf(logs);
  const message = redact((e as Error)?.message ?? String(e)).slice(0, 300);
  if (e instanceof TxError) return new ChainError(`${name ?? "transaction failed"}: ${message}`, name ?? "TransactionFailed", false, logs, e.signature);
  if (name) return new ChainError(`${name}: ${message}`, name, false, logs);
  // A simulation that failed without a program error (an account missing, a bad instruction) will fail again.
  if (logs.length > 0 || /simulat|preflight/i.test(message)) return new ChainError(message, "SimulationFailed", false, logs);
  return new ChainError(message, "Unavailable", true, logs);
}

export interface SenderOptions {
  sponsorUrl?: string | null;
  feePayer?: KeyPairSigner | null;
  priorityFee?: bigint;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (fields: Record<string, unknown>, msg: string) => void;
}

export type Build = (payer: TransactionSigner) => Promise<Instruction[]>;

export interface SendStats {
  sponsored: number;
  selfPaid: number;
  sponsorRefusals: number;
  lastSponsorRefusal: string | null;
}

export class Sender {
  private sponsorPayer: Address | null = null;
  readonly stats: SendStats = { sponsored: 0, selfPaid: 0, sponsorRefusals: 0, lastSponsorRefusal: null };
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly o: SenderOptions,
  ) {
    this.fetch = o.fetch ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Sends instructions signed by `signer` (a session key); returns the confirmed signature. */
  async send(signer: KeyPairSigner, build: Build, computeUnits: number): Promise<{ signature: string; via: "sponsor" | "fee payer" }> {
    if (this.o.sponsorUrl) {
      const sponsored = await this.viaSponsor(signer, build, computeUnits);
      if (sponsored) return { signature: sponsored, via: "sponsor" };
    }
    if (!this.o.feePayer) throw new ChainError(`the sponsor is busy (${this.stats.lastSponsorRefusal ?? "unavailable"}) and no fee payer is set`, "SponsorBusy", true);
    const feePayer = this.o.feePayer;
    try {
      const sent = await sendWithPayer(this.rpc, feePayer, await build(feePayer), { computeUnits, priorityFee: this.o.priorityFee ?? 10_000n, sleep: this.sleep });
      this.stats.selfPaid++;
      return { signature: sent.signature, via: "fee payer" };
    } catch (e) {
      throw toChainError(e);
    }
  }

  /** The sponsor's fee payer address, read once. */
  private async sponsorAddress(): Promise<Address> {
    if (this.sponsorPayer) return this.sponsorPayer;
    const res = await this.fetch(`${this.o.sponsorUrl}/v1/sponsor`);
    if (!res.ok) throw new Error(`the sponsor answered ${res.status}`);
    this.sponsorPayer = ((await res.json()) as { feePayer: Address }).feePayer;
    return this.sponsorPayer;
  }

  /**
   * Through the sponsor: the confirmed signature, or null when the sponsor cannot take it now
   * (unreachable, or over a budget) and the fee payer should. A transaction the sponsor's simulation
   * refuses throws, since it would fail for the fee payer too.
   */
  private async viaSponsor(signer: KeyPairSigner, build: Build, computeUnits: number): Promise<string | null> {
    let answer: { status: number; body: { signature?: string; error?: string; logs?: string[] } };
    try {
      const payer = await this.sponsorAddress();
      const ixs = await build(createNoopSigner(payer));
      const { value: bh } = await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
      const budget = [getSetComputeUnitLimitInstruction({ units: computeUnits }), getSetComputeUnitPriceInstruction({ microLamports: this.o.priorityFee ?? 10_000n })];
      const msg = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(payer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
        (m) => appendTransactionMessageInstructions([...budget, ...ixs], m),
      );
      const tx = await partiallySignTransaction([signer.keyPair], compileTransaction(msg));
      const res = await this.fetch(`${this.o.sponsorUrl}/v1/sponsor`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: getBase64EncodedWireTransaction(tx) }) });
      answer = { status: res.status, body: (await res.json().catch(() => ({}))) as typeof answer.body };
    } catch (e) {
      return this.refused(`the sponsor is unreachable: ${redact((e as Error).message).slice(0, 120)}`);
    }
    if (answer.status === 200 && answer.body.signature) {
      this.stats.sponsored++;
      await this.confirm(answer.body.signature);
      return answer.body.signature;
    }
    const why = answer.body.error ?? `HTTP ${answer.status}`;
    if (answer.status === 400) {
      const logs = answer.body.logs ?? [];
      const name = errorNameOf(logs);
      throw new ChainError(`${name ?? "refused"}: ${why}`, name ?? "SponsorRefused", false, logs);
    }
    return this.refused(why);
  }

  private refused(why: string): null {
    this.stats.sponsorRefusals++;
    this.stats.lastSponsorRefusal = why;
    this.o.log?.({ reason: why, fallback: this.o.feePayer ? "fee payer" : "none" }, "sponsor declined");
    return null;
  }

  /** Waits until `signature` is confirmed; throws a ChainError with its logs if it failed, or a retryable one if it never lands. */
  async confirm(signature: string, timeoutMs = 75_000): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      await this.sleep(1_000);
      const st = (await this.rpc.getSignatureStatuses([signature as Signature]).send()).value[0];
      if (st?.err) {
        const t = await this.rpc.getTransaction(signature as Signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send().catch(() => null);
        const logs = t?.meta?.logMessages ? [...t.meta.logMessages] : [];
        const name = errorNameOf(logs) ?? "TransactionFailed";
        throw new ChainError(`${name}: transaction ${signature} failed`, name, false, logs, signature);
      }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    }
    throw new ChainError(`transaction ${signature} was not confirmed in ${Math.round(timeoutMs / 1000)}s`, "NotConfirmed", true, [], signature);
  }
}
