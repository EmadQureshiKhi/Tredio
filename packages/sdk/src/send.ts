// Sending transactions: a priority fee, a fresh blockhash for every attempt, confirmation by
// polling, and a retry when a blockhash expires before the transaction lands.
import {
  appendTransactionMessageInstructions,
  type Commitment,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  type Instruction,
  type KeyPairSigner,
  pipe,
  type Rpc,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";

export interface SendOptions {
  computeUnits?: number;
  /** Micro-lamports per compute unit. */
  priorityFee?: bigint;
  attempts?: number;
  commitment?: Commitment;
  sleep?: (ms: number) => Promise<void>;
}

export interface Sent {
  signature: string;
  slot: bigint | null;
  logs: string[];
}

export class TxError extends Error {
  constructor(
    message: string,
    readonly signature: string,
    readonly logs: string[],
  ) {
    super(message);
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function send(rpc: Rpc<SolanaRpcApi>, feePayer: KeyPairSigner | TransactionSigner, instructions: Instruction[], o: SendOptions = {}): Promise<Sent> {
  const sleep = o.sleep ?? wait;
  const commitment = o.commitment ?? "confirmed";
  const budget = [getSetComputeUnitLimitInstruction({ units: o.computeUnits ?? 400_000 }), getSetComputeUnitPriceInstruction({ microLamports: o.priorityFee ?? 10_000n })];
  let last: unknown = null;
  for (let attempt = 0; attempt < (o.attempts ?? 3); attempt++) {
    const { value: bh } = await rpc.getLatestBlockhash({ commitment }).send();
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayerSigner(feePayer, m), (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m), (m) => appendTransactionMessageInstructions([...budget, ...instructions], m));
    const tx = await signTransactionMessageWithSigners(msg);
    const signature = getSignatureFromTransaction(tx);
    await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", skipPreflight: false, preflightCommitment: commitment, maxRetries: 0n }).send();
    for (;;) {
      await sleep(800);
      const { value } = await rpc.getSignatureStatuses([signature]).send();
      const st = value[0];
      if (st?.err) {
        const t = await rpc.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send().catch(() => null);
        throw new TxError(`transaction failed: ${JSON.stringify(st.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`, signature, t?.meta?.logMessages ? [...t.meta.logMessages] : []);
      }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
        const t = await rpc.getTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send().catch(() => null);
        return { signature, slot: st.slot, logs: t?.meta?.logMessages ? [...t.meta.logMessages] : [] };
      }
      const { value: height } = { value: await rpc.getBlockHeight({ commitment }).send() };
      if (height > bh.lastValidBlockHeight) {
        last = new Error(`blockhash expired before ${signature} landed`);
        break; // try again with a fresh blockhash
      }
    }
  }
  throw last ?? new Error("send failed");
}
