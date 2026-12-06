/**
 * Follows each program's transactions at `finalized`, oldest first:
 *
 * 1. `getSignaturesForAddress` pages back from the newest transaction to the program's cursor
 *    (the newest transaction already processed), stopping at the cursor's slot.
 * 2. The new transactions are fetched a chunk of whole slots at a time; failed ones are skipped.
 *    Within a slot they are put in block order (the RPC's `transactionIndex`, or the block's
 *    signature list).
 * 3. Each chunk's events, their derived rows and the cursor commit in one database transaction,
 *    so a crash repeats nothing: committing the same events again stores and applies nothing.
 *
 * Each program has its own cursor and applies only its own events, so a transaction that
 * touches two programs is read once for each.
 */
import { type ChainSource, type SignatureInfo, sleep, StoppedError } from "./chain";
import type { Sql } from "./db";
import { UNKNOWN } from "./decode";
import type { FollowedProgram } from "./deployments";
import { type ChainEvent, extractEvents, type TxRecord } from "./extract";
import { errorText, type Log } from "./log";
import { commitEvents, type Cursor, readCursor, writeSynced } from "./store";

export interface FollowerOptions {
  sql: Sql;
  chain: ChainSource;
  programs: FollowedProgram[];
  log: Log;
  signal: AbortSignal;
  pollMs: number;
  concurrency: number;
  chunkSize: number;
  /** With no cursor yet: from this slot on (inclusive). */
  startSlot?: number;
  /** With no cursor yet: from the slot after this transaction's. */
  startSignature?: string;
  /** Removes API keys from error messages before /health shows them. */
  redact?: (text: string) => string;
  /** Signatures per page (the RPC's maximum is 1000). */
  pageLimit?: number;
  now?: () => number;
}

export interface FollowStatus {
  startedAt: Date;
  /** Last time the loop made progress or retried (ms). */
  beat: number;
  /** The chain's finalized slot at the start of the latest poll. */
  chainSlot: number | null;
  /** The chain's slot the indexer last held everything up to, and when it read that slot. */
  syncedSlot: number | null;
  syncedAt: Date | null;
  cursors: Record<string, { slot: number | null; signature: string | null }>;
  eventsStored: number;
  /** Events of a followed program no decoder knows (stored as `Unknown`). */
  unknownEvents: number;
  /** Transactions whose logs the runtime cut short, so some of their events may be missing. */
  truncatedTransactions: number;
  lastError: string | null;
  lastErrorAt: Date | null;
}

/** Failed commits retried before each event runs on its own (see `applyEvents`). */
const ISOLATE_AFTER = 3;

/** A listed signature whose transaction the node does not serve yet: the cursor waits for it. */
export class NotServedYet extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotServedYet";
  }
}

export class Follower {
  readonly status: FollowStatus;
  private readonly now: () => number;

  constructor(private readonly o: FollowerOptions) {
    this.now = o.now ?? Date.now;
    this.status = {
      startedAt: new Date(this.now()),
      beat: this.now(),
      chainSlot: null,
      syncedSlot: null,
      syncedAt: null,
      cursors: {},
      eventsStored: 0,
      unknownEvents: 0,
      truncatedTransactions: 0,
      lastError: null,
      lastErrorAt: null,
    };
  }

  beat(): void {
    this.status.beat = this.now();
  }

  /** Records a failure for /health (redacted: the message may name an endpoint). */
  fail(message: string): void {
    this.status.lastError = (this.o.redact ?? ((t: string) => t))(message);
    this.status.lastErrorAt = new Date(this.now());
  }

  /** Polls until the signal fires; errors pause the loop (1 s doubling to 30 s) and it goes on. */
  async run(): Promise<void> {
    await this.loadState();
    let delay = 1_000;
    for (;;) {
      try {
        await this.poll();
        delay = 1_000;
        await sleep(this.o.pollMs, this.o.signal);
      } catch (e) {
        if (e instanceof StoppedError || this.o.signal.aborted) return;
        const message = errorText(e);
        if (e instanceof NotServedYet) {
          // A signature listed a moment before its node serves the transaction: a wait, not a failure.
          this.o.log.warn("transaction not served yet, retrying", { error: message, waitMs: delay });
        } else {
          this.fail(message);
          this.o.log.error("poll failed, retrying", { error: message, waitMs: delay });
        }
        this.beat();
        try {
          await sleep(delay, this.o.signal);
        } catch {
          return;
        }
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  private async loadState(): Promise<void> {
    for (const p of this.o.programs) {
      const c = await readCursor(this.o.sql, p.id);
      this.status.cursors[p.name] = { slot: c?.slot ?? null, signature: c?.signature ?? null };
      if (c?.syncedSlot !== null && c?.syncedSlot !== undefined && (this.status.syncedSlot === null || c.syncedSlot < this.status.syncedSlot)) {
        this.status.syncedSlot = c.syncedSlot;
        this.status.syncedAt = c.syncedAt;
      }
    }
  }

  /** One pass: every program drained up to the chain's current finalized slot. */
  async poll(): Promise<void> {
    const started = this.now();
    const head = await this.o.chain.slot();
    this.status.chainSlot = head;
    this.beat();
    for (const p of this.o.programs) await this.drain(p);
    const at = new Date(started);
    for (const p of this.o.programs) await writeSynced(this.o.sql, p.id, head, at);
    this.status.syncedSlot = head;
    this.status.syncedAt = at;
  }

  private async drain(p: FollowedProgram): Promise<void> {
    const pending = await this.listNew(p);
    if (pending.length === 0) return;
    this.o.log.info("new transactions", { program: p.name, count: pending.length, from: pending[0]!.slot, to: pending[pending.length - 1]!.slot });
    let i = 0;
    while (i < pending.length) {
      // Whole slots only, so the cursor always sits at the end of a slot.
      let j = i;
      while (j < pending.length && (j - i < this.o.chunkSize || pending[j]!.slot === pending[j - 1]!.slot)) j++;
      await this.processChunk(p, pending.slice(i, j));
      i = j;
    }
  }

  /** The program's transactions after its cursor (or the start options), oldest first. */
  private async listNew(p: FollowedProgram): Promise<SignatureInfo[]> {
    const cur = await readCursor(this.o.sql, p.id);
    const hasCursor = !!cur?.signature;
    const until = hasCursor ? cur!.signature! : undefined;
    // Every transaction of the cursor's slot was processed with it; a vanished cursor signature
    // must not page back to the beginning.
    const floor = hasCursor ? cur!.slot : null;
    const minSlot = hasCursor ? undefined : await this.startSlot();
    const limit = this.o.pageLimit ?? 1000;
    const out: SignatureInfo[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.o.chain.signatures(p.id, { before, until, limit });
      this.beat();
      let stop = false;
      for (const s of page) {
        if ((floor !== null && s.slot <= floor) || (minSlot !== undefined && s.slot < minSlot)) {
          stop = true;
          break;
        }
        out.push(s);
      }
      if (stop || page.length < limit) break;
      before = page[page.length - 1]!.signature;
    }
    // Newest first from the RPC; a stable sort keeps the listing's order inside a slot until
    // the block's own order replaces it.
    return out.reverse().sort((a, b) => a.slot - b.slot);
  }

  private resolvedStart: number | undefined | null = null;

  /** The first slot to read without a cursor: START_SLOT, or the slot after START_SIGNATURE's. */
  private async startSlot(): Promise<number | undefined> {
    if (this.resolvedStart !== null) return this.resolvedStart;
    if (this.o.startSignature) {
      const t = await this.o.chain.transaction(this.o.startSignature);
      if (!t) throw new Error(`START_SIGNATURE ${this.o.startSignature} is not a transaction the cluster knows`);
      return (this.resolvedStart = t.slot + 1);
    }
    return (this.resolvedStart = this.o.startSlot);
  }

  private async processChunk(p: FollowedProgram, chunk: SignatureInfo[]): Promise<void> {
    const ok = chunk.filter((s) => !s.failed);
    const txs = await mapLimit(ok, this.o.concurrency, async (s) => {
      const tx = await this.o.chain.transaction(s.signature);
      this.beat();
      if (!tx) throw new NotServedYet(`transaction ${s.signature} at slot ${s.slot} is not available yet`);
      return tx;
    });
    const ordered = await this.blockOrder(txs);
    const events: ChainEvent[] = [];
    for (const tx of ordered) {
      const x = extractEvents(tx, p);
      if (x.truncated) {
        this.status.truncatedTransactions++;
        this.o.log.error("transaction logs were truncated: events after the cut are missing", { program: p.name, signature: tx.signature, slot: tx.slot });
      }
      for (const e of x.events) {
        if (e.name === UNKNOWN) {
          this.status.unknownEvents++;
          this.o.log.warn("event the decoders do not know", { program: p.name, signature: e.signature, logIndex: e.logIndex, ...e.data });
        }
        events.push(e);
      }
    }
    // The listing's newest signature of the chunk's last slot: the next listing stops there.
    const last = chunk[chunk.length - 1]!;
    const cursor: Cursor = { program: p.id, signature: last.signature, slot: last.slot, blockTime: last.blockTime === null ? null : new Date(last.blockTime * 1000) };
    const stored = await this.commit(cursor, events);
    this.status.eventsStored += stored;
    this.status.cursors[p.name] = { slot: cursor.slot, signature: cursor.signature };
    this.o.log.info("indexed", { program: p.name, slot: last.slot, transactions: ok.length, skippedFailed: chunk.length - ok.length, events: events.length, stored });
  }

  /** Transactions in chain order: by slot, then by position in the block. */
  private async blockOrder(txs: TxRecord[]): Promise<TxRecord[]> {
    const bySlot = new Map<number, TxRecord[]>();
    for (const t of txs) {
      const list = bySlot.get(t.slot);
      if (list) list.push(t);
      else bySlot.set(t.slot, [t]);
    }
    const out: TxRecord[] = [];
    for (const slot of [...bySlot.keys()].sort((a, b) => a - b)) {
      const list = bySlot.get(slot)!;
      if (list.length > 1 && list.some((t) => t.txIndex === null)) {
        const sigs = await this.o.chain.blockSignatures(slot);
        this.beat();
        if (sigs) {
          const at = new Map(sigs.map((s, i) => [s, i]));
          for (const t of list) t.txIndex = at.get(t.signature) ?? null;
        }
        if (list.some((t) => t.txIndex === null)) this.o.log.warn("block order unknown: keeping the listing's order", { slot });
      }
      if (list.every((t) => t.txIndex !== null)) list.sort((a, b) => a.txIndex! - b.txIndex!);
      out.push(...list);
    }
    return out;
  }

  /**
   * `commitEvents` until it succeeds: a database error retries after a pause (1 s doubling to
   * 30 s), and after repeated failures each event runs on its own, so one that cannot be applied
   * is skipped (and logged) instead of holding the stream back forever.
   */
  private async commit(cursor: Cursor, events: ChainEvent[]): Promise<number> {
    let delay = 1_000;
    for (let attempt = 1; ; attempt++) {
      try {
        return await commitEvents(this.o.sql, cursor, events, this.o.log, attempt > ISOLATE_AFTER);
      } catch (e) {
        const message = errorText(e);
        this.fail(message);
        this.o.log.error("commit failed, retrying", { slot: cursor.slot, attempt, error: message });
        this.beat();
        await sleep(delay, this.o.signal);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }
}

/** `fn` over `items` with at most `limit` in flight, results in order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}
