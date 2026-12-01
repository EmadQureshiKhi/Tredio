import { type Address, AccountRole, createKeyPairSignerFromBytes, type Instruction, type KeyPairSigner, type Rpc, type Signature, type SolanaRpcApi } from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519.js";
import { send, TREDIO_PROGRAM_ADDRESS, tredio } from "@tredio/sdk";

/**
 * The two on-chain facts paid signals rest on.
 *
 * - A commitment: the backend's own key sends a transaction to the SPL Memo program whose memo is
 *   `tredio-signal:<sha256 hex of the signed signal>`, before the signal is stored. Anyone can read
 *   the memo and the block time back from the transaction.
 * - A purchase of early access: a deposit into the leader's trading account, in a transaction that
 *   also carries the memo `tredio-signals:<leader identity>:<buyer account>`, so a payment counts
 *   for the buyer it names and nobody else. The deposit is read from the event the Tredio program
 *   itself emitted in that transaction.
 */

export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address;
/** The commitment memo: `tredio-signal:<sha256 hex of the signed message>`. */
export const COMMIT_MEMO_PREFIX = "tredio-signal:";
/** The memo of an early-access purchase: `tredio-signals:<leader identity>:<buyer account>`. */
export const ACCESS_MEMO_PREFIX = "tredio-signals:";
export const accessMemo = (leader: string, buyer: string) => `${ACCESS_MEMO_PREFIX}${leader}:${buyer}`;

/** A Memo instruction, signed by `signer` so the memo names who wrote it. */
export function memoInstruction(text: string, signer: KeyPairSigner): Instruction {
  return { programAddress: MEMO_PROGRAM, accounts: [{ address: signer.address, role: AccountRole.READONLY_SIGNER, signer } as never], data: new TextEncoder().encode(text) };
}

/** A signer from a 32-byte Ed25519 seed. */
export async function signerFromSeed(seed: Uint8Array): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(new Uint8Array([...seed, ...ed25519.getPublicKey(seed)]));
}

/** Sends memos from one key. */
export class MemoSender {
  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    readonly signer: KeyPairSigner,
  ) {}

  get address(): string {
    return this.signer.address;
  }

  /** Sends `text` as a memo and waits for it to land; the signature and the block time (unix seconds). */
  async send(text: string): Promise<{ signature: string; at: number }> {
    const sent = await send(this.rpc, this.signer, [memoInstruction(text, this.signer)], { computeUnits: 100_000, priorityFee: 1_000n });
    const at = sent.slot !== null ? await this.rpc.getBlockTime(sent.slot).send().catch(() => null) : null;
    return { signature: sent.signature, at: Number(at ?? Math.floor(Date.now() / 1000)) };
  }
}

/** What a transaction shows, read from its logs frame by frame. */
export interface TxFacts {
  ok: boolean;
  /** Block time, unix seconds. */
  at: number | null;
  /** Memos the Memo program logged in its own frame. */
  memos: string[];
  /** Deposits the Tredio program emitted in its own frame. */
  deposits: Array<{ account: string; from: string; amount: bigint }>;
}

const INVOKE = /^Program (\w+) invoke \[\d+\]$/;
const EXIT = /^Program (\w+) (success|failed)/;
const MEMO = /^Program log: Memo \(len \d+\): "(.*)"$/;
const DATA = "Program data: ";

/**
 * The memos and Tredio deposits in a transaction's logs. A line counts only in the frame of the
 * program it claims to come from, so another program logging look-alike lines changes nothing.
 */
export function readLogs(logs: readonly string[], tredioProgram: string = TREDIO_PROGRAM_ADDRESS): Omit<TxFacts, "ok" | "at"> {
  const stack: string[] = [];
  const memos: string[] = [];
  const deposits: TxFacts["deposits"] = [];
  for (const line of logs) {
    const inv = INVOKE.exec(line);
    if (inv) {
      stack.push(inv[1]!);
      continue;
    }
    if (EXIT.test(line)) {
      stack.pop();
      continue;
    }
    const top = stack.at(-1);
    if (top === MEMO_PROGRAM) {
      const m = MEMO.exec(line);
      if (m) memos.push(JSON.parse(`"${m[1]}"`) as string);
    } else if (top === tredioProgram && line.startsWith(DATA)) {
      try {
        const e = tredio.parseDepositedEvent(Uint8Array.from(Buffer.from(line.slice(DATA.length), "base64")));
        deposits.push({ account: e.account, from: e.from, amount: e.amount });
      } catch {
        // Another event.
      }
    }
  }
  return { memos, deposits };
}

/** Reads a confirmed transaction's facts; null when the chain does not know it (yet). */
export async function readTransaction(rpc: Rpc<SolanaRpcApi>, signature: string): Promise<TxFacts | null> {
  const tx = await rpc.getTransaction(signature as Signature, { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 0 }).send();
  if (!tx) return null;
  const logs = (tx.meta?.logMessages ?? []) as readonly string[];
  return { ok: tx.meta?.err === null, at: tx.blockTime === null ? null : Number(tx.blockTime), ...readLogs(logs) };
}
