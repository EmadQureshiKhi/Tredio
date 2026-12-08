import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import type { Sql } from "../src/db";
import { IndexerReader } from "../src/indexer";
import { DB_REQUIRED, schemaClient } from "./helpers";

/**
 * The indexer reader against the indexer's own schema file (apps/indexer), applied in a schema of
 * its own, so a column the indexer renames fails here instead of in production.
 */

const SCHEMA = "backend_indexer_test";
const PERSON = "Pers1111111111111111111111111111111111111111";
const RIVAL = "Rivl1111111111111111111111111111111111111111";
const HOUSE = "Hous1111111111111111111111111111111111111111";
const at = (sec: number) => new Date(sec * 1000);
const NOW = 1_794_000_000;

let sql: Sql;
let ix: IndexerReader;

/** The indexer's schema file (`001_schema.sql`, in a folder of apps/indexer/src). */
function indexerSchemaFile(): string {
  const src = join(import.meta.dir, "..", "..", "apps", "indexer", "src");
  for (const d of readdirSync(src, { withFileTypes: true })) {
    if (d.isDirectory() && readdirSync(join(src, d.name)).includes("001_schema.sql")) return join(src, d.name, "001_schema.sql");
  }
  throw new Error("the indexer's schema file was not found");
}

beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error(DB_REQUIRED);
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.end();
  sql = await schemaClient(url, SCHEMA);
  await sql.unsafe(readFileSync(indexerSchemaFile(), "utf8"));
  ix = new IndexerReader(sql, SCHEMA);

  await sql`INSERT INTO cursor (program, signature, slot, synced_slot, synced_at) VALUES ('tredio', 'sigA', 500, 510, ${at(NOW - 20)}), ('faucet', 'sigB', 400, 505, ${at(NOW - 30)})`;
  await sql`INSERT INTO events (signature, log_index, slot, ix_index, program, name, data, raw) VALUES ('s1', 0, 1, 0, 'tredio', 'X', '{}', '\\x00'), ('s2', 0, 2, 0, 'tredio', 'Y', '{}', '\\x00')`;
  await sql`INSERT INTO oracle_runs (run_id, observed_at, updated, rejected, signers, at, slot, signature) VALUES (41, ${at(NOW - 100)}, 3, 0, 3, ${at(NOW - 95)}, 9, 'runsig')`;
  await sql`INSERT INTO accounts (account, kind, wallet, label, opened_at, first_seen) VALUES
    (${PERSON}, 'wallet', ${PERSON}, 0, ${at(NOW - 9000)}, ${at(NOW - 9000)}),
    (${RIVAL}, 'passkey', NULL, 0, ${at(NOW - 9000)}, ${at(NOW - 9000)}),
    (${HOUSE}, 'wallet', ${HOUSE}, 1, ${at(NOW - 9000)}, ${at(NOW - 9000)})`;
  await sql`INSERT INTO trends (number, identifier, status) VALUES (1, 'topic:world-cup', 'active'), (2, 'topic:old', 'retired')`;
  await sql`INSERT INTO series (id, trend, window_sec, number, opened_at, expiry, opening_index, up_mint, down_mint, outcome, settlement_index, settled_at)
            VALUES (10, 1, 86400, 1, ${at(NOW - 90_000)}, ${at(NOW - 3600)}, 50000000, 'up', 'down', 'up', 55000000, ${at(NOW - 3000)}),
                   (11, 1, 86400, 2, ${at(NOW - 3600)}, ${at(NOW + 80_000)}, 55000000, 'up2', 'down2', 'open', NULL, NULL)`;
  // The person bought 10 Up for 4 USDC in series 10, which settled Up and paid 10.
  await sql`INSERT INTO outcome_flows (signature, log_index, leg, account, series, side, kind, tokens, usdc, fee, at, slot) VALUES
    ('t1', 0, 0, ${PERSON}, 10, 'up', 'take', 10000000, -4000000, 8000, ${at(NOW - 50_000)}, 100),
    ('t1', 0, 1, ${HOUSE}, 10, 'up', 'fill', -10000000, 4000000, 0, ${at(NOW - 50_000)}, 100),
    ('w1', 0, 0, ${PERSON}, 10, 'up', 'winnings', -10000000, 10000000, 0, ${at(NOW - 2000)}, 200),
    ('t2', 0, 0, ${RIVAL}, 11, 'down', 'take', 5000000, -2000000, 0, ${at(NOW - 500)}, 300)`;
  await sql`INSERT INTO positions (account, series, up, down, updated_at) VALUES (${RIVAL}, 11, 0, 5000000, ${at(NOW - 500)})`;
  await sql`INSERT INTO book_trades (signature, log_index, series, side, taker_dir, maker_seq, maker, taker, tick, size, usdc, fee, at, slot) VALUES
    ('t1', 1, 10, 'up', 'buy', 1, ${HOUSE}, ${PERSON}, 400, 10000000, 4000000, 8000, ${at(NOW - 50_000)}, 100),
    ('t2', 1, 11, 'down', 'buy', 2, ${HOUSE}, ${RIVAL}, 400, 5000000, 2000000, 4000, ${at(NOW - 500)}, 300),
    ('t3', 1, 11, 'down', 'buy', 3, ${RIVAL}, ${HOUSE}, 400, 1000000, 400000, 800, ${at(NOW - 400)}, 310)`;
  // Perps: the rival lost 3 USDC on a closed long; the house holds an open short.
  await sql`INSERT INTO perp_positions (owner, seq, trend, is_long, status, requested_margin, qty, margin, entry_index, fee_open, opened_at, open_signature, exit_index, payout, closed_at, close_signature)
            VALUES (${RIVAL}, 1, 1, true, 'closed', 10000000, 2000000000000000000, 9900000, 50000000, 100000, ${at(NOW - 8000)}, 'po', 45000000, 7000000, ${at(NOW - 7000)}, 'pc'),
                   (${HOUSE}, 1, 1, false, 'open', 20000000, 4000000000000000000, 19800000, 50000000, 200000, ${at(NOW - 6000)}, 'ho', NULL, NULL, NULL, NULL)`;
  await sql`INSERT INTO coin_balances (trend, account, balance, updated_at) VALUES (1, ${PERSON}, 0, ${at(NOW)}), (1, ${RIVAL}, 3000000, ${at(NOW)})`;
});

afterAll(async () => {
  await sql.end();
});

describe("IndexerReader", () => {
  test("progress: each program's cursor, the slot all are held to and when", async () => {
    expect(await ix.progress()).toEqual({
      programs: [
        { program: "faucet", slot: 400, syncedSlot: 505, syncedAt: (NOW - 30) * 1000 },
        { program: "tredio", slot: 500, syncedSlot: 510, syncedAt: (NOW - 20) * 1000 },
      ],
      syncedSlot: 505,
      syncedAt: (NOW - 30) * 1000,
      eventsProcessed: 2,
    });
  });

  test("trading accounts by who runs them", async () => {
    expect(await ix.accountsByLabel()).toEqual({ people: 2, house: 1, demo: 0 });
  });

  test("the oracle's last run with its signer count, and settlements", async () => {
    expect(await ix.oracle(NOW)).toEqual({ lastRun: { runId: 41, updated: 3, rejected: 0, signers: 3, at: NOW - 100, signature: "runsig" }, lastSettlementAt: NOW - 3000, settlements24h: 1 });
  });

  test("an account's summary says its kind and label, and realizes PnL on settled series and closed perps", async () => {
    const p = await ix.account(PERSON);
    expect(p).toMatchObject({ kind: "wallet", isPasskey: false, wallet: PERSON, label: 0, outcomeHoldingCount: 0, coinHoldingCount: 0 });
    expect(p!.stats).toMatchObject({ realizedPnlUsdc: 6, closedTrades: 1, wins: 1, volumeUsdc: 4 });
    const r = await ix.account(RIVAL);
    expect(r).toMatchObject({ kind: "passkey", isPasskey: true, outcomeHoldingCount: 1, coinHoldingCount: 1, perpOpenPositionCount: 0 });
    expect(r!.stats.perProduct.perp).toBeCloseTo(-3);
    expect((await ix.account(HOUSE))!.label).toBe(1);
    expect(await ix.account("Nobd1111111111111111111111111111111111111111")).toBeNull();
  });

  test("the leaderboard counts people only", async () => {
    const traders = await ix.traders(10);
    expect(traders.map((t) => [t.account, t.realizedPnlUsdc])).toEqual([
      [PERSON, 6],
      [RIVAL, -3],
    ]);
    expect(traders.every((t) => t.label === 0)).toBe(true);
  });

  test("with demo, the team's labelled demo traders list beside people with their label; the house never does", async () => {
    const DEMO = "Demo111111111111111111111111111111111111111";
    await sql`INSERT INTO accounts (account, kind, wallet, label, opened_at, first_seen) VALUES (${DEMO}, 'wallet', ${DEMO}, 2, ${at(NOW - 9000)}, ${at(NOW - 9000)})`;
    await sql`INSERT INTO perp_positions (owner, seq, trend, is_long, status, requested_margin, qty, margin, fee_open, opened_at, open_signature, payout, closed_at, close_signature)
              VALUES (${DEMO}, 1, 1, true, 'closed', 10000000, 1, 10000000, 0, ${at(NOW - 5000)}, 'do', 11000000, ${at(NOW - 4000)}, 'dc')`;
    expect((await ix.traders(10)).map((t) => t.account)).toEqual([PERSON, RIVAL]);
    // One closed trade is no record: a demo trader lists only once it has one.
    expect((await ix.traders(10, undefined, { demo: true })).map((t) => t.account)).toEqual([PERSON, RIVAL]);
    for (let i = 0; i < 10; i++) {
      await sql`INSERT INTO perp_positions (owner, seq, trend, is_long, status, requested_margin, qty, margin, fee_open, opened_at, open_signature, payout, closed_at, close_signature)
                VALUES (${DEMO}, ${10 + i}, 3, true, 'closed', 10000000, 1, 10000000, 0, ${at(NOW - 86_400 * (i % 3) - 50)}, ${`do${i}`}, 10000000, ${at(NOW - 86_400 * (i % 3) - 40)}, ${`dc${i}`})`;
    }
    const all = await ix.traders(10, undefined, { demo: true });
    expect(all.map((t) => [t.account, t.label, t.ranked])).toEqual([
      [DEMO, 2, true],
      [PERSON, 0, false],
      [RIVAL, 0, false],
    ]);
    expect(all.some((t) => t.account === HOUSE)).toBe(false);
    // Demo rows take only the room people leave: with room for two, both people stay.
    expect((await ix.traders(2, undefined, { demo: true })).map((t) => t.account)).toEqual([PERSON, RIVAL]);
  });

  test("traders with a record rank first; a record built against one's own other accounts does not count", async () => {
    // Below the bar: one closed trade on one day each.
    expect((await ix.traders(10)).map((t) => [t.account, t.ranked, t.activeDays])).toEqual([
      [PERSON, false, 1],
      [RIVAL, false, 1],
    ]);
    expect((await ix.traders(10))[0]!.needs).toEqual([
      { what: "closedTrades", have: 1, need: 10 },
      { what: "activeDays", have: 1, need: 3 },
      { what: "volumeUsdc", have: 4, need: 100 },
    ]);
    // ACE closes ten perps over three days for a small loss; TWIN does the same but its book trades
    // were mostly with SIB, opened from the same network.
    const ACE = "Ace11111111111111111111111111111111111111111";
    const TWIN = "Twin1111111111111111111111111111111111111111";
    const SIB = "Sib11111111111111111111111111111111111111111";
    for (const [owner, base] of [[ACE, 0], [TWIN, 100]] as const) {
      for (let i = 0; i < 10; i++) {
        const opened = at(NOW - 86_400 * (i % 3) - 60);
        await sql`INSERT INTO perp_positions (owner, seq, trend, is_long, status, requested_margin, qty, margin, fee_open, opened_at, open_signature, payout, closed_at, close_signature)
                  VALUES (${owner}, ${base + i}, 3, true, 'closed', 20000000, 1, 20000000, 0, ${opened}, ${`o${owner}${i}`}, 19500000, ${opened}, ${`c${owner}${i}`})`;
      }
    }
    await sql`INSERT INTO book_trades (signature, log_index, series, side, taker_dir, maker_seq, maker, taker, tick, size, usdc, fee, at, slot) VALUES
      ('w1', 1, 99, 'up', 'buy', 1, ${SIB}, ${TWIN}, 400, 1, 90000000, 0, ${at(NOW - 100)}, 900),
      ('w2', 1, 99, 'up', 'buy', 2, ${HOUSE}, ${TWIN}, 400, 1, 10000000, 0, ${at(NOW - 100)}, 901)`;
    const networks = async () => new Map([[TWIN, "198.51.100.7"], [SIB, "198.51.100.7"], [ACE, "203.0.113.1"]]);
    const t = await ix.traders(10, networks);
    expect(t.map((x) => [x.account, x.ranked, x.related])).toEqual([
      [ACE, true, false],
      [PERSON, false, false],
      [RIVAL, false, false],
      [TWIN, false, true],
    ]);
    expect(t[0]).toMatchObject({ realizedPnlUsdc: -5, closedTrades: 10, activeDays: 3, volumeUsdc: 200, needs: [] });
    // Without the networks, TWIN's record counts.
    expect((await ix.traders(10)).find((x) => x.account === TWIN)!.ranked).toBe(true);
  });

  test("standing reads an account's days, volume and closed trades; a key maps to its wallet's account or the one holding it as a live session", async () => {
    expect(await ix.standing(PERSON, (NOW + 2 * 86_400) * 1000)).toEqual({ activeDays: 1, volumeUsdc: 4, closedTrades: 1, ageDays: 2, label: 0, selfOpened: false });
    expect(await ix.standing(HOUSE, NOW * 1000)).toMatchObject({ label: 1 });
    expect(await ix.standing("Nobd1111111111111111111111111111111111111111", NOW * 1000)).toEqual({ activeDays: 0, volumeUsdc: 0, closedTrades: 0, ageDays: 0, label: 0, selfOpened: false });
    const KEY = "Key11111111111111111111111111111111111111111";
    const OLD = "Old11111111111111111111111111111111111111111";
    await sql`INSERT INTO sessions (account, session, expires_at, allowed, daily_cap, granted_at, revoked_at, signature) VALUES
      (${RIVAL}, ${KEY}, now() + interval '1 day', 1, 1, now(), NULL, 'g1'),
      (${RIVAL}, ${OLD}, now() + interval '1 day', 1, 1, now(), now(), 'g2')`;
    expect(await ix.accountOfSigner(PERSON)).toBe(PERSON);
    expect(await ix.accountOfSigner(KEY)).toBe(RIVAL);
    expect(await ix.accountOfSigner(OLD)).toBeNull();
    expect(await ix.accountOfSigner(RIVAL)).toBeNull();
  });

  test("activity carries each item's transaction signature and trend", async () => {
    const items = await ix.activity(RIVAL, 10);
    expect(items.map((i) => [i.kind, i.identifier, i.tx])).toEqual([
      ["outcome", "topic:world-cup", "t2"],
      ["perp", "topic:world-cup", "pc"],
    ]);
    expect(items[1]).toMatchObject({ status: "closed", entry: 50, exit: 45 });
    expect(items[1]!.pnlUsdc).toBeCloseTo(-3);
  });

  test("holdings come from positions, with the average-cost book of each side", async () => {
    const [h] = await ix.outcomeHoldings(RIVAL);
    expect(h).toMatchObject({ series: 11, trend: "topic:world-cup", downBalance: "5000000", downPosition: "5000000", downCostBasis: "2000000", outcome: "open" });
  });

  test("trend stats leave the team's accounts out of volume, traders and holders; open interest is the market's", async () => {
    const s = await ix.trend("topic:world-cup", NOW);
    expect(s).toMatchObject({ traderCount: 2, holderCount: 1, perpOpenPositionCount: 1, perpLongOpenInterestUsdc: 0 });
    // Book volume from people's takes (4 + 2), plus the rival's perp margin (9.9).
    expect(s!.volumeUsdc).toBeCloseTo(15.9);
    expect(s!.perpShortOpenInterestUsdc).toBeCloseTo(200);
    // The demo trader's closed perp (10 USDC of margin) counts apart, never in the people's figures.
    expect(s!.demo).toEqual({ volumeUsdc: 10, volume24hUsdc: 10, tradeCount: 1, traderCount: 1 });
    expect(await ix.trend("topic:nothing", NOW)).toBeNull();
    // A trend only the demo traders traded: null for people, its demo figures when asked.
    await sql`INSERT INTO trends (number, identifier, status) VALUES (5, 'topic:demo-only', 'active')`;
    await sql`INSERT INTO perp_positions (owner, seq, trend, is_long, status, requested_margin, qty, margin, fee_open, opened_at, open_signature)
              VALUES ('Demo111111111111111111111111111111111111111', 2, 5, false, 'closed', 4000000, 1, 4000000, 0, ${at(NOW - 100)}, 'd2')`;
    expect(await ix.trend("topic:demo-only", NOW)).toBeNull();
    expect((await ix.trend("topic:demo-only", NOW, { withDemo: true }))!.demo).toEqual({ volumeUsdc: 4, volume24hUsdc: 4, tradeCount: 1, traderCount: 1 });
  });
});
