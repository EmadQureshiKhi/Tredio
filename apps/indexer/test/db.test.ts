import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect, DERIVED_TABLES, LAYOUT, lockSchema, migrate, RAW_TABLES, type Sql, VIEWS } from "../src/db";
import { extractEvents } from "../src/extract";
import { silentLog } from "../src/log";
import { commitEvents, readCursor, rebuild } from "../src/store";
import { ALICE, ALICE_WALLET, BOB, COIN_MINT, DEST, HOUSE, HOUSE_WALLET, M, MARKET, PASSKEY, PROGRAMS, scenario, SESSION, SESSION_2, SPONSOR, T0, TREDIO } from "./fixtures";
import { commitAll, count, freshSchema, rows, snapshot, TEST_DATABASE_URL } from "./support";

const txs = scenario();
const EVENTS = txs.reduce((n, t) => n + PROGRAMS.reduce((m, p) => m + extractEvents(t, p).events.length, 0), 0);
/** The block time of the transaction at `slot`. */
const at = (slot: number) => new Date((T0 + slot) * 1000);
const ts = (s: number) => new Date((T0 + s) * 1000);
const n = (v: bigint | number) => v.toString();

describe.skipIf(!TEST_DATABASE_URL)("derived tables", () => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let sql: Sql;

  beforeAll(async () => {
    db = await freshSchema();
    sql = db.sql;
    expect(await commitAll(sql, txs)).toBe(EVENTS);
  });
  afterAll(() => db.drop());

  test("every table of the schema is raw or derived, and the view exists", async () => {
    const r = await sql`select table_name, table_type from information_schema.tables where table_schema = ${db.schema}`;
    expect(r.filter((x) => x.table_type === "BASE TABLE").map((x) => x.table_name as string).sort()).toEqual([...DERIVED_TABLES, ...RAW_TABLES].sort());
    expect(r.filter((x) => x.table_type === "VIEW").map((x) => x.table_name)).toEqual([...VIEWS]);
  });

  test("raw events, the unknown one included, and the cursors", async () => {
    expect(EVENTS).toBe(75);
    expect(await count(sql, "events")).toBe(EVENTS);
    expect(await count(sql, "events where name = 'Unknown'")).toBe(1);
    expect(await count(sql, "events where slot = 120")).toBe(0);
    const [first] = await sql`select * from events order by slot, tx_index, log_index limit 1`;
    expect(first).toMatchObject({ signature: "sig-100-0", log_index: 4, slot: "100", tx_index: 0, ix_index: 1, program: "tredio", instruction: "Initialize", name: "ConfigChanged" });
    expect(first!.data).toMatchObject({ admin: expect.any(String), paused: 0, rpIdHash: "07".repeat(32) });
    expect(await readCursor(sql, TREDIO)).toMatchObject({ signature: "sig-121-0", slot: 121, blockTime: at(121) });
    const drip = await sql`select program, name, ix_index from events where program = 'faucet'`;
    expect([...drip]).toEqual([{ program: "faucet", name: "Dripped", ix_index: 2 }]);
  });

  test("admin changes", async () => {
    expect(await rows(sql`select threshold, array_length(signers, 1) as n from signer_changes`)).toEqual([{ threshold: 2, n: 3 }]);
    expect(await rows(sql`select staleness_limit, max_move_bps, attention_floor from params_changes`)).toEqual([{ staleness_limit: "900", max_move_bps: "5000", attention_floor: "5000000" }]);
    expect(await count(sql, "config_changes where paused = 0")).toBe(1);
    expect(await rows(sql`select destination, amount from fee_withdrawals`)).toEqual([{ destination: DEST, amount: n(M) }]);
  });

  test("registry: the trend, its points, status, settlement and runs", async () => {
    const [trend] = await sql`select * from trends`;
    expect(trend).toMatchObject({
      number: 1,
      identifier: "topic:openai",
      registry_slot: 0,
      asset_class: 6,
      status: "active",
      index: n(70n * M),
      raw: n(70n * M),
      peak_index: n(70n * M),
      surfacer: ALICE,
      review_request_hash: "01".repeat(32),
      listed_signers: 2,
      created_at: ts(300),
      updated_at: ts(1530),
      status_since: ts(300),
    });
    expect(await rows(sql`select at, index, raw, clamped, run_id from index_points order by at`)).toEqual([
      { at: ts(300), index: n(40n * M), raw: n(40n * M), clamped: false, run_id: null },
      { at: ts(600), index: n(60n * M), raw: n(80n * M), clamped: true, run_id: "1" },
      { at: ts(1530), index: n(70n * M), raw: n(70n * M), clamped: false, run_id: "2" },
    ]);
    expect(await rows(sql`select trend, from_status, to_status, at from trend_status_changes`)).toEqual([{ trend: 1, from_status: "empty", to_status: "active", at: ts(300) }]);
    expect(await rows(sql`select trend, expiry, value, missed from settlements`)).toEqual([{ trend: 1, expiry: ts(1520), value: n(70n * M), missed: false }]);
    expect(await rows(sql`select run_id, updated, rejected, signers from oracle_runs order by run_id`)).toEqual([
      { run_id: "1", updated: 1, rejected: 1, signers: 3 },
      { run_id: "2", updated: 1, rejected: 0, signers: 3 },
    ]);
    expect(await rows(sql`select run_id, trend, registry_slot, reason from rejected_items`)).toEqual([{ run_id: "1", trend: 9, registry_slot: 5, reason: 1 }]);
  });

  test("series: supplies, backing and settlement", async () => {
    const [s] = await sql`select * from series`;
    expect(s).toMatchObject({ id: "1", trend: 1, window_sec: 900, outcome: "up", settlement_index: n(70n * M), settled_at: at(111), up_supply: n(90n * M), down_supply: n(105n * M), backing: n(90n * M), market: null });
  });

  test("positions, seats and holdings follow every lock and fill", async () => {
    expect(await rows(sql`select account, up, down from positions order by account`)).toEqual(
      [
        { account: HOUSE, up: n(80n * M), down: n(105n * M) },
        { account: ALICE, up: "0", down: "0" },
      ].sort((a, b) => a.account.localeCompare(b.account)),
    );
    expect(await rows(sql`select owner, usdc, up, down from seats`)).toEqual([{ owner: HOUSE, usdc: "0", up: "0", down: "0" }]);
    expect(await rows(sql`select series, owner, usdc, up, down from seat_collections`)).toEqual([{ series: "1", owner: HOUSE, usdc: "7500000", up: n(30n * M), down: n(5n * M) }]);
    expect(await rows(sql`select up, down from outcome_holdings where account = ${HOUSE}`)).toEqual([{ up: n(80n * M), down: n(105n * M) }]);
    expect(await rows(sql`select account, side, to_wallet, amount from outcome_moves`)).toEqual([{ account: HOUSE, side: "up", to_wallet: true, amount: n(10n * M) }]);
  });

  test("outcome flows, one leg per side of each fill", async () => {
    const flows = await rows(sql`select account, side, kind, tokens, usdc, fee from outcome_flows order by slot, log_index, leg`);
    expect(flows).toEqual([
      { account: HOUSE, side: "set", kind: "mint", tokens: n(100n * M), usdc: n(-100n * M), fee: "0" },
      { account: ALICE, side: "set", kind: "mint", tokens: n(20n * M), usdc: n(-20n * M), fee: "0" },
      { account: ALICE, side: "up", kind: "take", tokens: n(10n * M), usdc: "-5511000", fee: "11000" },
      { account: HOUSE, side: "up", kind: "fill", tokens: n(-10n * M), usdc: "5500000", fee: "0" },
      { account: ALICE, side: "down", kind: "take", tokens: n(-5n * M), usdc: "1996000", fee: "4000" },
      { account: HOUSE, side: "down", kind: "fill", tokens: n(5n * M), usdc: "-2000000", fee: "0" },
      { account: ALICE, side: "set", kind: "redeem", tokens: n(-5n * M), usdc: n(5n * M), fee: "0" },
      { account: ALICE, side: "up", kind: "winnings", tokens: n(-25n * M), usdc: n(25n * M), fee: "0" },
      { account: ALICE, side: "down", kind: "winnings", tokens: n(-10n * M), usdc: "0", fee: "0" },
    ]);
  });

  test("book: the market, orders, trades and skips", async () => {
    const [m] = await sql`select * from book_markets`;
    expect(m).toMatchObject({ series: "1", market: MARKET, volume_usdc: "7500000", trades: 2, fees: "0", fees_swept: "15000", last_tick_up: 550, last_tick_down: 400, closed_at: at(112) });
    expect(await rows(sql`select seq, owner, side, dir, tick, size, remaining, status from book_orders order by seq`)).toEqual([
      { seq: "1", owner: HOUSE, side: "up", dir: "sell", tick: 550, size: n(40n * M), remaining: n(30n * M), status: "cancelled" },
      { seq: "2", owner: HOUSE, side: "down", dir: "buy", tick: 400, size: n(10n * M), remaining: n(5n * M), status: "cancelled" },
      { seq: "3", owner: HOUSE, side: "up", dir: "buy", tick: 560, size: n(5n * M), remaining: n(5n * M), status: "cancelled" },
      { seq: "4", owner: ALICE, side: "up", dir: "sell", tick: 700, size: n(4n * M), remaining: n(4n * M), status: "cancelled" },
    ]);
    expect(await rows(sql`select side, taker_dir, maker_seq, maker, taker, tick, size, usdc, fee from book_trades order by log_index`)).toEqual([
      { side: "up", taker_dir: "buy", maker_seq: "1", maker: HOUSE, taker: ALICE, tick: 550, size: n(10n * M), usdc: "5500000", fee: "11000" },
      { side: "down", taker_dir: "sell", maker_seq: "2", maker: HOUSE, taker: ALICE, tick: 400, size: n(5n * M), usdc: "2000000", fee: "4000" },
    ]);
    expect(await rows(sql`select owner, reason, unfilled from book_skips`)).toEqual([{ owner: ALICE, reason: 1, unfilled: n(3n * M) }]);
  });

  test("perps: positions with their state and history", async () => {
    const p = await rows(sql`select owner, seq, status, requested_margin, margin, entry_index, exit_index, fee_open, fee_close, payout, pnl, funding, shortfall, liquidator, reward, equity, refund_reason from perp_positions order by owner, seq`);
    const byKey = Object.fromEntries(p.map((r) => [`${(r as { owner: string }).owner}#${(r as { seq: string }).seq}`, r]));
    expect(byKey[`${ALICE}#0`]).toMatchObject({ status: "closed", requested_margin: n(20n * M), margin: "19940179", entry_index: n(70n * M), exit_index: n(90n * M), fee_open: "59821", fee_close: "30000", payout: n(23n * M), pnl: n(5n * M), funding: "100", shortfall: n(M), refund_reason: null });
    expect(byKey[`${BOB}#0`]).toMatchObject({ status: "refunded", refund_reason: 2, margin: null });
    expect(byKey[`${BOB}#1`]).toMatchObject({ status: "liquidated", liquidator: ALICE, reward: "100000", equity: "-5000", payout: "0", exit_index: n(125n * M) });
    expect(await rows(sql`select kind from perp_history where owner = ${ALICE} order by slot, log_index`)).toEqual(
      ["requested_open", "opened", "requested_close", "refunded", "requested_close", "late_close", "socialized_loss", "closed"].map((kind) => ({ kind })),
    );
    expect(await count(sql, "perp_history")).toBe(13);
    expect(await rows(sql`select trend, at, cum_long, cum_short, mark from perp_funding order by slot`)).toEqual([
      { trend: 1, at: ts(1600), cum_long: "0", cum_short: "0", mark: n(70n * M) },
      { trend: 1, at: ts(1700), cum_long: "1000", cum_short: "-900", mark: n(90n * M) },
    ]);
    expect(await rows(sql`select account, amount, cash from pool_deposits`)).toEqual([{ account: HOUSE, amount: n(1000n * M), cash: n(1000n * M) }]);
  });

  test("coins: the curve mirrored through floor raises, a reopening and graduation", async () => {
    const [c] = await sql`select * from curves`;
    expect(c).toMatchObject({
      trend: 1,
      mint: COIN_MINT,
      stage: "graduated",
      virtual_quote: n(2300n * M),
      reserve: "0",
      sold: n(36_000n * M),
      floor_reserve: "0",
      graduation_liquidity: "0",
      pool_quote: n(110n * M),
      pool_coins: n(910_000n * M),
      spot: n(1_210n * 10n ** 14n),
      peak_at_creation: n(70n * M),
      volume_usdc: n(119_900_000n),
      trades: 3,
      graduated_at: at(118),
    });
    expect(await rows(sql`select trader, is_buy, usdc, coins, fee, graduated from coin_trades order by log_index`)).toEqual([
      { trader: ALICE, is_buy: true, usdc: n(100n * M), coins: n(40_000n * M), fee: n(M), graduated: false },
      { trader: ALICE, is_buy: false, usdc: "9900000", coins: n(4_000n * M), fee: "100000", graduated: false },
      { trader: ALICE, is_buy: true, usdc: n(10n * M), coins: n(90_000n * M), fee: "30000", graduated: true },
    ]);
    expect(await rows(sql`select trend, account, balance from coin_balances`)).toEqual([{ trend: 1, account: ALICE, balance: n(125_000n * M) }]);
    expect(await rows(sql`select account, to_wallet, amount from coin_moves`)).toEqual([{ account: ALICE, to_wallet: true, amount: n(1_000n * M) }]);
  });

  test("the curve between trades: reserve, fee shares and the reopening", async () => {
    // Replay up to the sell, before the floor sync, in a schema of its own.
    const other = await freshSchema();
    try {
      const upToSell = txs.filter((t) => t.slot < 118);
      await commitAll(other.sql, upToSell);
      const t118 = txs.find((t) => t.slot === 118)!;
      const events = extractEvents(t118, PROGRAMS[0]!).events.filter((e) => e.ixIndex <= 3);
      await commitEvents(other.sql, null, events, silentLog);
      const [c] = await other.sql`select stage, virtual_quote, reserve, sold, floor_reserve, graduation_liquidity, spot from curves`;
      expect(c).toEqual({ stage: "open", virtual_quote: n(2200n * M), reserve: n(89n * M), sold: n(36_000n * M), floor_reserve: "330000", graduation_liquidity: "330000", spot: n(2_290n * 10n ** 15n) });
    } finally {
      await other.drop();
    }
  });

  test("curation and its claims", async () => {
    expect(await rows(sql`select surfacer, source, amount from curation order by slot, log_index`)).toEqual([
      { surfacer: ALICE, source: "perps", amount: "8973" },
      { surfacer: ALICE, source: "perps", amount: "4500" },
      { surfacer: ALICE, source: "coins", amount: "100000" },
    ]);
    expect(await rows(sql`select account, amount from curation_claims`)).toEqual([{ account: ALICE, amount: "13473" }]);
  });

  test("accounts, labels, sessions, deposits, withdrawals and drips", async () => {
    expect(await rows(sql`select account, kind, wallet, passkey, rent_payer, sponsored, label from accounts order by opened_at, account`)).toEqual(
      expect.arrayContaining([
        { account: ALICE, kind: "wallet", wallet: ALICE_WALLET, passkey: null, rent_payer: SPONSOR, sponsored: true, label: 0 },
        { account: BOB, kind: "passkey", wallet: null, passkey: Buffer.from(PASSKEY).toString("hex"), rent_payer: BOB, sponsored: false, label: 0 },
        { account: HOUSE, kind: "wallet", wallet: HOUSE_WALLET, passkey: null, rent_payer: HOUSE_WALLET, sponsored: false, label: 1 },
      ]),
    );
    expect(await count(sql, "accounts")).toBe(3);
    expect(await rows(sql`select session, expires_at, allowed, daily_cap, revoked_at from sessions order by granted_at`)).toEqual([
      { session: SESSION, expires_at: ts(86_400), allowed: 255, daily_cap: n(100n * M), revoked_at: at(119) },
      { session: SESSION_2, expires_at: ts(90_000), allowed: 3, daily_cap: n(5n * M), revoked_at: null },
    ]);
    expect(await rows(sql`select account, depositor, amount, balance from deposits`)).toEqual([{ account: ALICE, depositor: ALICE_WALLET, amount: n(500n * M), balance: n(500n * M) }]);
    expect(await rows(sql`select account, destination, amount, balance from withdrawals`)).toEqual([{ account: ALICE, destination: DEST, amount: n(50n * M), balance: n(300n * M) }]);
    expect(await rows(sql`select wallet, amount, drawn_today from faucet_drips`)).toEqual([{ wallet: ALICE_WALLET, amount: n(1000n * M), drawn_today: n(1000n * M) }]);
  });

  test("committing everything again stores and applies nothing", async () => {
    const before = await snapshot(sql);
    expect(await commitAll(sql, txs)).toBe(0);
    expect(await snapshot(sql)).toEqual(before);
  });

  test("a rebuild from the stored events gives the same tables", async () => {
    const before = await snapshot(sql);
    const r = await rebuild(sql, silentLog, 3);
    expect(r).toEqual({ events: EVENTS, skipped: 0 });
    expect(await snapshot(sql)).toEqual(before);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("the schema", () => {
  test("a schema with tables of another layout or cluster is refused", async () => {
    const db = await freshSchema();
    try {
      await expect(migrate(db.sql, db.schema, "mainnet")).rejects.toThrow(/holds devnet data/);
      await db.sql`update meta set value = 'older' where key = 'layout'`;
      await expect(migrate(db.sql, db.schema, "devnet")).rejects.toThrow(/another layout \(older\)/);
      await db.sql`drop table meta`;
      await expect(migrate(db.sql, db.schema, "devnet")).rejects.toThrow(/another layout \(unmarked\)/);
    } finally {
      await db.drop();
    }
  });

  test("migrations run again without change, and mark the layout", async () => {
    const db = await freshSchema();
    try {
      await migrate(db.sql, db.schema, "devnet");
      expect(await rows(db.sql`select key, value from meta order by key`)).toEqual([
        { key: "cluster", value: "devnet" },
        { key: "layout", value: LAYOUT },
      ]);
    } finally {
      await db.drop();
    }
  });

  test("one process at a time holds a schema", async () => {
    const db = await freshSchema();
    const other = connect(TEST_DATABASE_URL!, db.schema);
    try {
      const release = await lockSchema(db.sql, db.schema);
      expect(release).not.toBeNull();
      expect(await lockSchema(other, db.schema)).toBeNull();
      await release!();
      const again = await lockSchema(other, db.schema);
      expect(again).not.toBeNull();
      await again!();
    } finally {
      await other.end({ timeout: 5 });
      await db.drop();
    }
  });
});
