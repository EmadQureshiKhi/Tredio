/**
 * Building, simulating and sending a trade signed by the session key. The fee payer is the sponsor
 * (`TREDIO_SPONSOR_URL`: it checks, simulates, co-signs and sends) or the session key itself. A
 * simulation runs without signatures and returns the post-state of the accounts asked for, so a
 * dry run shows what a trade would do without sending it.
 */
import {
  type Address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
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
import { type ProgramError, programError } from "./errors";

export interface Simulation {
  ok: boolean;
  error: ProgramError | null;
  logs: string[];
  unitsConsumed: number | null;
  /** Post-state data of each watched account (null when it does not exist after). */
  accounts: Map<string, Uint8Array | null>;
}

export interface Sent {
  signature: string;
  ok: boolean;
  error: ProgramError | null;
  logs: string[];
  /** Lamports the sponsor reported spending, when sponsored. */
  sponsorLamports: number | null;
}

export interface TxSender {
  /** The fee payer, and the payer of any account the trade creates (a position, a holding). */
  readonly payer: TransactionSigner;
  readonly sponsored: boolean;
  simulate(ixs: Instruction[], watch: Address[]): Promise<Simulation>;
  send(ixs: Instruction[]): Promise<Sent>;
}

export interface SenderOptions {
  rpc: Rpc<SolanaRpcApi>;
  session: KeyPairSigner;
  /** The sponsor service's base URL (it serves GET and POST /v1/sponsor), or null to pay with the session key. */
  sponsorUrl: string | null;
  computeUnits?: number;
  /** Micro-lamports per compute unit. */
  priorityFee?: bigint;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The sender for the configured fee payer: asks the sponsor for its address first. */
export async function createSender(o: SenderOptions): Promise<TxSender> {
  const fetchImpl = o.fetchImpl ?? fetch;
  let payer: TransactionSigner = o.session;
  let base: string | null = null;
  if (o.sponsorUrl) {
    base = o.sponsorUrl.replace(/\/+$/, "");
    const res = await fetchImpl(`${base}/v1/sponsor`, { signal: AbortSignal.timeout(10_000) }).catch((e) => {
      throw new Error(`the sponsor at ${base} is unreachable: ${String((e as Error).message ?? e)}`);
    });
    const info = (await res.json().catch(() => null)) as { feePayer?: string } | null;
    if (!res.ok || !info?.feePayer) throw new Error(`the sponsor at ${base} answered ${res.status} without a fee payer`);
    payer = createNoopSigner(info.feePayer as Address);
  }
  return new Sender(o, payer, base, fetchImpl);
}

class Sender implements TxSender {
  readonly sponsored: boolean;
  constructor(
    private readonly o: SenderOptions,
    readonly payer: TransactionSigner,
    private readonly sponsorBase: string | null,
    private readonly fetchImpl: typeof fetch,
  ) {
    this.sponsored = sponsorBase !== null;
  }

  private async message(ixs: Instruction[]) {
    const { value: bh } = await this.o.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const budget = [getSetComputeUnitLimitInstruction({ units: this.o.computeUnits ?? 400_000 }), getSetComputeUnitPriceInstruction({ microLamports: this.o.priorityFee ?? 10_000n })];
    return pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(this.payer.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
      (m) => appendTransactionMessageInstructions([...budget, ...ixs], m),
    );
  }

  async simulate(ixs: Instruction[], watch: Address[]): Promise<Simulation> {
    const tx = compileTransaction(await this.message(ixs));
    const sim = await this.o.rpc
      .simulateTransaction(getBase64EncodedWireTransaction(tx), {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: "confirmed",
        accounts: { addresses: watch, encoding: "base64" },
      })
      .send();
    const v = sim.value;
    const logs = [...(v.logs ?? [])];
    const accounts = new Map<string, Uint8Array | null>();
    const b64 = getBase64Encoder();
    watch.forEach((a, i) => {
      const acc = v.accounts?.[i] as { data: [string, string]; lamports: bigint } | null | undefined;
      accounts.set(a, acc && acc.lamports > 0n ? Uint8Array.from(b64.encode(acc.data[0])) : null);
    });
    return { ok: !v.err, error: programError(v.err, logs), logs, unitsConsumed: v.unitsConsumed === undefined ? null : Number(v.unitsConsumed), accounts };
  }

  async send(ixs: Instruction[]): Promise<Sent> {
    const compiled = compileTransaction(await this.message(ixs));
    const signed = await partiallySignTransaction([this.o.session.keyPair], compiled);
    let signature: string;
    let sponsorLamports: number | null = null;
    if (this.sponsorBase) {
      const res = await this.fetchImpl(`${this.sponsorBase}/v1/sponsor`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transaction: getBase64EncodedWireTransaction(signed) }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json().catch(() => null)) as { signature?: string; lamports?: number; error?: string; logs?: string[] } | null;
      if (!res.ok || !body?.signature) {
        const logs = body?.logs ?? [];
        const err = programError(body?.error ?? `sponsor answered ${res.status}`, logs);
        return { signature: "", ok: false, error: err, logs, sponsorLamports: null };
      }
      signature = body.signature;
      sponsorLamports = body.lamports ?? null;
    } else {
      signature = getSignatureFromTransaction(signed as Parameters<typeof getSignatureFromTransaction>[0]);
      await this.o.rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3n }).send();
    }
    return { ...(await this.confirm(signature)), sponsorLamports };
  }

  /** Polls until the transaction is confirmed or fails, for up to a minute. */
  private async confirm(signature: string): Promise<Omit<Sent, "sponsorLamports">> {
    const sleep = this.o.sleep ?? wait;
    for (let i = 0; i < 75; i++) {
      await sleep(800);
      const st = (await this.o.rpc.getSignatureStatuses([signature as Signature]).send()).value[0];
      if (!st) continue;
      if (st.err || st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") {
        const t = await this.o.rpc.getTransaction(signature as Signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send().catch(() => null);
        const logs = t?.meta?.logMessages ? [...t.meta.logMessages] : [];
        return { signature, ok: !st.err, error: programError(st.err, logs), logs };
      }
    }
    return { signature, ok: false, error: { code: null, name: "Unconfirmed", message: "the transaction was not confirmed within a minute; check it before trading again" }, logs: [] };
  }
}
