/**
 * The cluster, through the SDK's RPC pool (Helius keys within their limits, then the public
 * endpoint). Every read is at `finalized`, so nothing the indexer stores can be rolled back. A
 * call that fails is retried with a backoff (1 s doubling to 30 s) until it succeeds or the
 * indexer stops.
 */
import { address, type Commitment, createSolanaRpcFromTransport, type Signature } from "@solana/kit";
import { type Cluster, poolTransport } from "@tredio/sdk";
import { toTxRecord, type TxRecord } from "./extract";
import { errorText, type Log } from "./log";

export const COMMITMENT: Commitment = "finalized";

export interface SignatureInfo {
  signature: string;
  slot: number;
  blockTime: number | null;
  failed: boolean;
}

/** What the follower reads from the cluster; tests give a fake. */
export interface ChainSource {
  slot(): Promise<number>;
  /** Newest first, at most `limit`, older than `before` and newer than `until`. */
  signatures(program: string, o: { before?: string; until?: string; limit: number }): Promise<SignatureInfo[]>;
  /** Null when the node does not have it (yet). */
  transaction(signature: string): Promise<TxRecord | null>;
  /** The block's transaction signatures in block order; null for a skipped slot. */
  blockSignatures(slot: number): Promise<string[] | null>;
}

export interface EndpointState {
  /** `helius 1`, `helius 2`, ... or `public`: never the key. */
  endpoint: string;
  resting: boolean;
  restingForSec: number;
  calls: number;
}

export class StoppedError extends Error {
  constructor() {
    super("stopped");
    this.name = "StoppedError";
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new StoppedError());
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new StoppedError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RpcChainOptions {
  cluster: Cluster;
  heliusKeys: string[];
  log: Log;
  signal?: AbortSignal;
  /** Called on every attempt, so the liveness check sees the loop is working. */
  onAttempt?: () => void;
  /** Called with each failure (already redacted by the caller's log). */
  onError?: (message: string) => void;
  redact?: (text: string) => string;
}

export class RpcChain implements ChainSource {
  private readonly transport: ReturnType<typeof poolTransport>;
  private readonly rpc: ReturnType<typeof createSolanaRpcFromTransport>;
  private readonly names = new Map<string, string>();
  private readonly redact: (t: string) => string;

  constructor(private readonly o: RpcChainOptions) {
    this.redact = o.redact ?? ((t) => t);
    this.transport = poolTransport({
      cluster: o.cluster,
      heliusKeys: o.heliusKeys,
      log: (msg, f) => o.log.warn(msg, { ...f, endpoint: this.nameOf(String(f.endpoint ?? "")) }),
    });
    let helius = 0;
    for (const e of this.transport.endpoints) this.names.set(e.label, e.label.startsWith("helius") ? `helius ${++helius}` : e.label.startsWith("extra") ? "extra" : "public");
    this.rpc = createSolanaRpcFromTransport(this.transport);
  }

  private nameOf(label: string): string {
    return this.names.get(label) ?? "endpoint";
  }

  endpoints(now = Date.now()): EndpointState[] {
    return this.transport.endpoints.map((e) => ({
      endpoint: this.nameOf(e.label),
      resting: e.restUntil > now,
      restingForSec: Math.max(0, Math.ceil((e.restUntil - now) / 1000)),
      calls: e.calls,
    }));
  }

  private async retrying<T>(what: string, run: () => Promise<T>): Promise<T> {
    let delay = 1_000;
    for (let attempt = 1; ; attempt++) {
      this.o.onAttempt?.();
      try {
        return await run();
      } catch (e) {
        if (this.o.signal?.aborted) throw new StoppedError();
        const message = this.redact(`${what}: ${errorText(e)}`);
        this.o.onError?.(message);
        const wait = Math.round(delay * (0.75 + Math.random() * 0.5));
        this.o.log.warn("rpc call failed, retrying", { what, attempt, waitMs: wait, error: message });
        await sleep(wait, this.o.signal);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  slot(): Promise<number> {
    return this.retrying("getSlot", async () => Number(await this.rpc.getSlot({ commitment: COMMITMENT }).send()));
  }

  signatures(program: string, o: { before?: string; until?: string; limit: number }): Promise<SignatureInfo[]> {
    return this.retrying("getSignaturesForAddress", async () => {
      const config: { commitment: "finalized"; limit: number; before?: Signature; until?: Signature } = { commitment: "finalized", limit: o.limit };
      if (o.before) config.before = o.before as Signature;
      if (o.until) config.until = o.until as Signature;
      const rows: readonly { signature: string; slot: bigint; blockTime: bigint | null; err: unknown }[] = await this.rpc
        .getSignaturesForAddress(address(program), config as Parameters<typeof this.rpc.getSignaturesForAddress>[1])
        .send();
      return rows.map((r) => ({ signature: r.signature, slot: Number(r.slot), blockTime: r.blockTime === null ? null : Number(r.blockTime), failed: r.err !== null }));
    });
  }

  transaction(signature: string): Promise<TxRecord | null> {
    return this.retrying("getTransaction", async () => {
      const res = await this.rpc.getTransaction(signature as Signature, { commitment: COMMITMENT, encoding: "json", maxSupportedTransactionVersion: 0 }).send();
      return toTxRecord(signature, res);
    });
  }

  blockSignatures(slot: number): Promise<string[] | null> {
    return this.retrying("getBlock", async () => {
      try {
        const b = await this.rpc
          .getBlock(BigInt(slot), { commitment: COMMITMENT, transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: 0 })
          .send();
        return b ? [...b.signatures] : null;
      } catch (e) {
        // -32007: the slot was skipped; -32009: missing in long-term storage.
        if (/-3200[79]|skipped|missing in long-term storage/i.test(errorText(e))) return null;
        throw e;
      }
    });
  }
}
