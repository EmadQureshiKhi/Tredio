import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ChainSource, SignatureInfo } from "../src/chain";
import type { Sql } from "../src/db";
import type { TxRecord } from "../src/extract";
import { Follower, mapLimit } from "../src/follow";
import { type Log, silentLog } from "../src/log";
import { readCursor } from "../src/store";
import { ALICE, ev, FAUCET, PROGRAMS, scenario, SESSION, TREDIO, tx } from "./fixtures";
import { commitAll, count, freshSchema, rows, snapshot, TEST_DATABASE_URL } from "./support";

/**
 * A cluster in memory. Listings are newest first; inside a slot they follow `listingOrder`
 * (block order unless a test says otherwise). `transaction` can hide `transactionIndex` and
 * answer null a number of times.
 */
class FakeChain implements ChainSource {
  head = 1_000;
  calls = { signatures: 0, transaction: 0, block: 0 };
  nulls = new Map<string, number>();
  hideTxIndex = false;
  listingOrder: (a: TxRecord, b: TxRecord) => number = (a, b) => (a.txIndex ?? 0) - (b.txIndex ?? 0);

  constructor(public txs: TxRecord[]) {}

  private touches(t: TxRecord, program: string) {
    return t.topLevelPrograms.includes(program);
  }

  private listing(program: string): TxRecord[] {
    return this.txs
      .filter((t) => this.touches(t, program))
      .sort((a, b) => a.slot - b.slot || this.listingOrder(a, b))
      .reverse();
  }

  async slot() {
    return this.head;
  }

  async signatures(program: string, o: { before?: string; until?: string; limit: number }): Promise<SignatureInfo[]> {
    this.calls.signatures++;
    let list = this.listing(program);
    if (o.before) list = list.slice(list.findIndex((t) => t.signature === o.before) + 1);
    if (o.until) {
      const i = list.findIndex((t) => t.signature === o.until);
      if (i >= 0) list = list.slice(0, i);
    }
    return list.slice(0, o.limit).map((t) => ({ signature: t.signature, slot: t.slot, blockTime: t.blockTime, failed: t.failed }));
  }

  async transaction(signature: string): Promise<TxRecord | null> {
    this.calls.transaction++;
    const left = this.nulls.get(signature) ?? 0;
    if (left > 0) {
      this.nulls.set(signature, left - 1);
      return null;
    }
    const t = this.txs.find((x) => x.signature === signature);
    return t ? { ...t, txIndex: this.hideTxIndex ? null : t.txIndex } : null;
  }

  async blockSignatures(slot: number): Promise<string[] | null> {
    this.calls.block++;
    // Other programs' transactions fill the block around ours.
    const block = Array.from({ length: 16 }, (_, i) => `other-${slot}-${i}`);
    for (const t of this.txs.filter((x) => x.slot === slot)) block[t.txIndex ?? 0] = t.signature;
    return block;
  }
}

function follower(sql: Sql, chain: ChainSource, o: { startSlot?: number; startSignature?: string; chunkSize?: number; log?: Log; signal?: AbortSignal } = {}) {
  return new Follower({ sql, chain, programs: PROGRAMS, log: silentLog, signal: new AbortController().signal, pollMs: 10, concurrency: 3, chunkSize: o.chunkSize ?? 4, pageLimit: 3, ...o });
}

describe.skipIf(!TEST_DATABASE_URL)("following the programs", () => {
  let direct: Awaited<ReturnType<typeof freshSchema>>;
  let expected: Record<string, unknown[]>;

  beforeAll(async () => {
    direct = await freshSchema();
    await commitAll(direct.sql, scenario());
    expected = await snapshot(direct.sql);
  });
  afterAll(() => direct.drop());

  test("the whole history, paged and chunked, gives the same tables as committing it in order", async () => {
    const db = await freshSchema();
    try {
      const chain = new FakeChain(scenario());
      const f = follower(db.sql, chain);
      await f.poll();
      expect(await snapshot(db.sql)).toEqual(expected);
      expect(await count(db.sql, "events")).toBe(75);
      expect(f.status).toMatchObject({ chainSlot: 1000, syncedSlot: 1000, eventsStored: 75, unknownEvents: 1, truncatedTransactions: 0, lastError: null });
      expect(f.status.cursors).toEqual({ tredio: { slot: 121, signature: "sig-121-0" }, faucet: { slot: 102, signature: "sig-102-0" } });
      expect(await readCursor(db.sql, FAUCET)).toMatchObject({ signature: "sig-102-0", slot: 102, syncedSlot: 1000 });
      // The failed transaction was never fetched.
      expect(chain.calls.transaction).toBe(scenario().filter((t) => !t.failed).length + 1);

      // Nothing new: one listing per program, nothing fetched.
      const before = { ...chain.calls };
      await f.poll();
      expect(chain.calls.signatures - before.signatures).toBe(2);
      expect(chain.calls.transaction).toBe(before.transaction);

      // A new transaction is picked up alone; a restarted follower repeats nothing.
      chain.txs.push(tx({ slot: 130, ixs: [{ name: "SetLabel", events: [ev("AccountLabelled", { account: ALICE, label: 2 })] }] }));
      await f.poll();
      expect(await rows(db.sql`select label from accounts where account = ${ALICE}`)).toEqual([{ label: 2 }]);
      const again = follower(db.sql, chain);
      const fetched = chain.calls.transaction;
      await again.poll();
      expect(chain.calls.transaction).toBe(fetched);
      expect(await count(db.sql, "events")).toBe(76);
    } finally {
      await db.drop();
    }
  });

  test("a transaction the node does not have yet holds the cursor until it does", async () => {
    const db = await freshSchema();
    try {
      const chain = new FakeChain(scenario().filter((t) => t.slot <= 105));
      chain.nulls.set("sig-104-0", 1);
      const f = follower(db.sql, chain, { chunkSize: 1 });
      await expect(f.poll()).rejects.toThrow(/sig-104-0 at slot 104 is not available yet/);
      expect(await readCursor(db.sql, TREDIO)).toMatchObject({ slot: 103 });
      expect(f.status.syncedSlot).toBeNull();
      await f.poll();
      expect(await readCursor(db.sql, TREDIO)).toMatchObject({ slot: 105, syncedSlot: 1000 });
      expect(await count(db.sql, "oracle_runs")).toBe(1);
    } finally {
      await db.drop();
    }
  });

  test("waiting for a transaction the node does not serve yet is a warning, not a failure", async () => {
    const db = await freshSchema();
    const stop = new AbortController();
    const logged: Array<[string, string]> = [];
    const log = { debug() {}, info() {}, warn: (m: string) => void logged.push(["warn", m]), error: (m: string) => void logged.push(["error", m]) };
    try {
      const chain = new FakeChain(scenario().filter((t) => t.slot <= 105));
      chain.nulls.set("sig-104-0", 1);
      const f = follower(db.sql, chain, { chunkSize: 1, log, signal: stop.signal });
      const running = f.run();
      for (let i = 0; i < 100 && (await readCursor(db.sql, TREDIO))?.slot !== 105; i++) await new Promise((r) => setTimeout(r, 50));
      stop.abort();
      await running;
      expect(logged).toEqual([["warn", "transaction not served yet, retrying"]]);
      expect(f.status.lastError).toBeNull();
      expect(await readCursor(db.sql, TREDIO)).toMatchObject({ slot: 105 });
    } finally {
      stop.abort();
      await db.drop();
    }
  });

  test("transactions of one slot apply in block order, whatever order the listing gives", async () => {
    const db = await freshSchema();
    try {
      const grant = tx({ slot: 200, txIndex: 3, ixs: [{ name: "OwnerCall", events: [ev("SessionGranted", { account: ALICE, session: SESSION, expires: 1_900_000_000n, allowed: 1, dailyCap: 1 })] }] });
      const revoke = tx({ slot: 200, txIndex: 9, ixs: [{ name: "OwnerCall", events: [ev("SessionRevoked", { account: ALICE, session: SESSION })] }] });
      const chain = new FakeChain([revoke, grant]);
      chain.hideTxIndex = true;
      // Listed against block order.
      chain.listingOrder = (a, b) => (b.txIndex ?? 0) - (a.txIndex ?? 0);
      await follower(db.sql, chain).poll();
      expect(chain.calls.block).toBe(1);
      expect(await rows(db.sql`select session, revoked_at is not null as revoked from sessions`)).toEqual([{ session: SESSION, revoked: true }]);
      expect(await rows(db.sql`select signature, tx_index from events order by tx_index`)).toEqual([
        { signature: grant.signature, tx_index: 3 },
        { signature: revoke.signature, tx_index: 9 },
      ]);
      // The cursor is the listing's newest signature of the slot, so the next listing stops there.
      expect(await readCursor(db.sql, TREDIO)).toMatchObject({ slot: 200, signature: grant.signature });
    } finally {
      await db.drop();
    }
  });

  test("START_SLOT and START_SIGNATURE bound the first read", async () => {
    const db = await freshSchema();
    try {
      const chain = new FakeChain(scenario());
      await follower(db.sql, chain, { startSlot: 117 }).poll();
      expect(await rows(db.sql`select min(slot)::int as s from events where program = 'tredio'`)).toEqual([{ s: 117 }]);
      expect(await count(db.sql, "faucet_drips")).toBe(0);
    } finally {
      await db.drop();
    }
    const db2 = await freshSchema();
    try {
      await follower(db2.sql, new FakeChain(scenario()), { startSignature: "sig-119-0" }).poll();
      expect(await rows(db2.sql`select distinct slot::int from events`)).toEqual([{ slot: 121 }]);
    } finally {
      await db2.drop();
    }
  });

  test("a cursor signature the node no longer lists does not page back to the beginning", async () => {
    const db = await freshSchema();
    try {
      await db.sql`insert into cursor (program, signature, slot) values (${TREDIO}, 'vanished', 118), (${FAUCET}, 'vanished', 500)`;
      await follower(db.sql, new FakeChain(scenario())).poll();
      expect(await rows(db.sql`select distinct slot::int from events order by 1`)).toEqual([{ slot: 119 }, { slot: 121 }]);
    } finally {
      await db.drop();
    }
  });

  test("truncated logs are counted", async () => {
    const db = await freshSchema();
    try {
      const f = follower(db.sql, new FakeChain([tx({ slot: 5, truncate: true, ixs: [{ name: "SetLabel", events: [ev("AccountLabelled", { account: ALICE, label: 1 })] }] })]));
      await f.poll();
      expect(f.status.truncatedTransactions).toBe(1);
      expect(await count(db.sql, "events")).toBe(1);
    } finally {
      await db.drop();
    }
  });
});

describe("mapLimit", () => {
  test("keeps order and the limit", async () => {
    let inFlight = 0;
    let most = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (x) => {
      most = Math.max(most, ++inFlight);
      await Bun.sleep(x);
      inFlight--;
      return x * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(most).toBe(2);
  });
});
