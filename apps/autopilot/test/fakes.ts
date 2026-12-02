import postgres from "postgres";
import { applySchema } from "../../../backend/src/db";
import type { AccountView, Chain, OpenRequest, PerpEvent, PerpEventBody, PerpView, RegistryView, SignerName, TrendView } from "../src/chain";
import { ExecutorDb, type Sql } from "../src/db";
import { ChainError } from "../src/send";

/**
 * A chain the executor can trade against in tests: trading accounts with sessions enforced the way
 * the program enforces them, perp requests that create position accounts, and a keeper that fills,
 * refunds or closes them, emitting the program's events.
 */

export const T = 1_800_000_000;
export const EXECUTOR_KEY = "AutoPi1otExecutorKey11111111111111111111111";
export const BOT_KEY = "AutoPi1otBotSessionKey1111111111111111111111";
export const USER = "UserTradingAccount1111111111111111111111111";
export const BOT = "BotTradingAccount11111111111111111111111111";
export const LEADER = "LeaderTradingAccount111111111111111111111111";
export const PERP_ORDER = 1 << 4;
export const AUTOPILOT_ACTIONS = (1 << 4) | (1 << 2) | (1 << 3) | (1 << 1);

export function trend(over: Partial<TrendView> = {}): TrendView {
  return {
    identifier: "crypto:sol",
    number: 7,
    slot: 6,
    status: "active",
    index: 50,
    updatedAt: T - 30,
    tradable: true,
    catchingUp: { long: false, short: false },
    history: [],
    ...over,
  };
}

export class FakeChain implements Chain {
  trends: TrendView[] = [trend()];
  readonly accounts = new Map<string, AccountView>();
  readonly positions = new Map<string, PerpView>();
  readonly events = new Map<string, PerpEvent[]>();
  readonly sent: Array<{ kind: "open" | "close" | "margin"; signer: SignerName; owner: string; seq: bigint; acceptableIndex?: bigint; margin?: bigint; leverageBps?: number }> = [];
  /** Errors the next sends throw, in order. */
  readonly failNext: ChainError[] = [];
  /** The time the fake program checks sessions at. */
  now = T;
  keys: Partial<Record<SignerName, string>> = { executor: EXECUTOR_KEY, bot: BOT_KEY };
  /** Runs at the start of each open request, before the program's checks (another trade landing first, say). */
  beforeOpen: (() => void) | null = null;
  private n = 0;

  account(address: string): Promise<AccountView | null> {
    const a = this.accounts.get(address);
    return Promise.resolve(a ? structuredClone(a) : null);
  }

  open(address: string, usdc: number, sessions: Array<{ key: string; expires?: number; allowed?: number; dailyCap?: number; spent?: number }>): void {
    this.accounts.set(address, {
      address,
      usdc: BigInt(Math.round(usdc * 1e6)),
      perpSeq: 0n,
      openPerps: 0,
      sessions: sessions.map((s) => ({ key: s.key, expires: s.expires ?? T + 7 * 86_400, allowed: s.allowed ?? AUTOPILOT_ACTIONS, dailyCap: BigInt(Math.round((s.dailyCap ?? 500) * 1e6)), spent: BigInt(Math.round((s.spent ?? 0) * 1e6)), day: Math.floor(T / 86_400) })),
    });
  }

  registry(nowSec: number): Promise<RegistryView> {
    return Promise.resolve({ at: nowSec, stalenessLimit: 900, trends: this.trends.map((t) => ({ ...t })) });
  }

  sessionKey(signer: SignerName): string | null {
    return this.keys[signer] ?? null;
  }

  identifierOf(n: number): Promise<string> {
    return Promise.resolve(this.trends.find((t) => t.number === n)?.identifier ?? `topic:n${n}`);
  }

  private key = (account: string, seq: bigint) => `${account}:${seq}`;

  perps(keys: ReadonlyArray<{ account: string; seq: bigint }>): Promise<Array<PerpView | null>> {
    return Promise.resolve(keys.map((k) => {
      const p = this.positions.get(this.key(k.account, k.seq));
      return p ? { ...p } : null;
    }));
  }

  perpsOf(account: string): Promise<PerpView[]> {
    return Promise.resolve([...this.positions.values()].filter((p) => p.account === account).map((p) => ({ ...p })));
  }

  perpEvents(account: string, seq: bigint): Promise<PerpEvent[]> {
    return Promise.resolve([...(this.events.get(this.key(account, seq)) ?? [])]);
  }

  private emit(account: string, seq: bigint, body: PerpEventBody): string {
    const signature = `sig${++this.n}`;
    const k = this.key(account, seq);
    this.events.set(k, [...(this.events.get(k) ?? []), { ...body, signature, at: this.now } as PerpEvent]);
    return signature;
  }

  /** The program's session check (`authorize`), throwing its error names. */
  private authorize(signer: SignerName, owner: string, outflow: bigint): AccountView {
    const a = this.accounts.get(owner);
    if (!a) throw new ChainError("AccountNotInitialized", "AccountNotInitialized", false);
    const s = a.sessions.find((x) => x.key === this.keys[signer]);
    if (!s) throw new ChainError("NotAuthorized", "NotAuthorized", false);
    if (this.now > s.expires) throw new ChainError("SessionExpired", "SessionExpired", false);
    if ((s.allowed & PERP_ORDER) === 0) throw new ChainError("ActionNotAllowed", "ActionNotAllowed", false);
    const day = Math.floor(this.now / 86_400);
    if (day !== s.day) {
      s.day = day;
      s.spent = 0n;
    }
    if (s.spent + outflow > s.dailyCap) throw new ChainError("DailyCapReached", "DailyCapReached", false);
    s.spent += outflow;
    return a;
  }

  async requestOpen(signer: SignerName, r: OpenRequest): Promise<string> {
    this.beforeOpen?.();
    const fail = this.failNext.shift();
    if (fail) throw fail;
    const a = this.authorize(signer, r.owner, r.margin);
    if (r.seq !== a.perpSeq) throw new ChainError("seeds", "ConstraintSeeds", false);
    if (a.usdc < r.margin) throw new ChainError("InsufficientFunds", "InsufficientFunds", false);
    a.usdc -= r.margin;
    a.perpSeq += 1n;
    a.openPerps += 1;
    this.positions.set(this.key(r.owner, r.seq), { account: r.owner, seq: r.seq, trendNumber: r.trendNumber, slot: r.slot, state: "pending_open", isLong: r.isLong, leverageBps: r.leverageBps, margin: r.margin, qty: 0n, entryIndex: 0n, openedAt: 0, deadline: this.now + 180 });
    this.sent.push({ kind: "open", signer, owner: r.owner, seq: r.seq, acceptableIndex: r.acceptableIndex, margin: r.margin, leverageBps: r.leverageBps });
    return this.emit(r.owner, r.seq, { kind: "requested", close: false, margin: r.margin });
  }

  async requestClose(signer: SignerName, r: { owner: string; seq: bigint; acceptableIndex: bigint }): Promise<string> {
    const fail = this.failNext.shift();
    if (fail) throw fail;
    this.authorize(signer, r.owner, 0n);
    const p = this.positions.get(this.key(r.owner, r.seq));
    if (!p || p.state !== "open") throw new ChainError("NotOpen", "NotOpen", false);
    p.state = "pending_close";
    this.sent.push({ kind: "close", signer, owner: r.owner, seq: r.seq, acceptableIndex: r.acceptableIndex });
    return this.emit(r.owner, r.seq, { kind: "requested", close: true, margin: p.margin });
  }

  async addMargin(signer: SignerName, r: { owner: string; seq: bigint; amount: bigint }): Promise<string> {
    this.authorize(signer, r.owner, r.amount);
    this.sent.push({ kind: "margin", signer, owner: r.owner, seq: r.seq, margin: r.amount });
    return `sig${++this.n}`;
  }

  /** The keeper fills every pending request at `index` points (opens: fee 10 bps of notional out of the margin). */
  fill(index: number): void {
    const units = BigInt(Math.round(index * 1e6));
    for (const [k, p] of this.positions) {
      if (p.state === "pending_open") {
        const lev = BigInt(p.leverageBps);
        const net = (p.margin * 100_000_000n) / (100_000_000n + lev * 10n);
        const fee = p.margin - net;
        const qty = (((net * lev) / 10_000n) * 10n ** 18n) / units;
        Object.assign(p, { state: "open", entryIndex: units, qty, margin: net, openedAt: this.now });
        this.emit(p.account, p.seq, { kind: "opened", qty, margin: net, entryIndex: units, fee });
      } else if (p.state === "pending_close") this.close(k, p, units, false);
    }
  }

  /** The keeper refunds every pending open (and sends pending closes back to open) with `reason`. */
  refund(reason: number): void {
    for (const [k, p] of this.positions) {
      if (p.state === "pending_open") {
        this.positions.delete(k);
        const a = this.accounts.get(p.account)!;
        a.usdc += p.margin;
        a.openPerps -= 1;
        this.emit(p.account, p.seq, { kind: "refunded", reason, margin: p.margin });
      } else if (p.state === "pending_close") {
        p.state = "open";
        this.emit(p.account, p.seq, { kind: "refunded", reason, margin: 0n });
      }
    }
  }

  private close(k: string, p: PerpView, units: bigint, retired: boolean): void {
    const move = units - p.entryIndex;
    const pnl = ((p.isLong ? move : -move) * p.qty) / (10n ** 18n);
    const fee = retired ? 0n : (((p.qty * units) / 10n ** 18n) * 10n) / 10_000n;
    const equity = BigInt(p.margin) + pnl;
    const payout = equity > fee ? equity - fee : 0n;
    this.positions.delete(k);
    const a = this.accounts.get(p.account);
    if (a) {
      a.usdc += payout;
      a.openPerps -= 1;
    }
    this.emit(p.account, p.seq, { kind: "closed", exitIndex: units, pnl, funding: 0n, fee: equity > fee ? fee : 0n, payout, retired });
  }

  liquidate(account: string, seq: bigint, index: number): void {
    const k = this.key(account, seq);
    this.positions.delete(k);
    this.emit(account, seq, { kind: "liquidated", exitIndex: BigInt(Math.round(index * 1e6)), equity: 0n, reward: 0n });
  }

  /** A position the leader opened itself (filled at once). */
  leaderOpens(account: string, isLong: boolean, marginUsdc: number, leverage: number, index: number, on = this.trends[0]!): bigint {
    const a = this.accounts.get(account) ?? (this.open(account, 10_000, []), this.accounts.get(account)!);
    const seq = a.perpSeq;
    a.perpSeq += 1n;
    const margin = BigInt(Math.round(marginUsdc * 1e6));
    this.positions.set(this.key(account, seq), { account, seq, trendNumber: on.number, slot: on.slot, state: "pending_open", isLong, leverageBps: leverage * 10_000, margin, qty: 0n, entryIndex: 0n, openedAt: 0, deadline: this.now + 180 });
    this.fill(index);
    return seq;
  }

  leaderCloses(account: string, seq: bigint, index: number): void {
    const k = this.key(account, seq);
    this.close(k, this.positions.get(k)!, BigInt(Math.round(index * 1e6)), false);
  }
}

export const DB_URL = process.env.TEST_DATABASE_URL;
export const DB_NOTICE = "TEST_DATABASE_URL is not set: the executor's database tests are skipped (they need a Postgres database they may use a schema of)";
/** The schema these tests own in the test database: dropped and made again for each file. */
const SCHEMA = "autopilot_executor_test";

/** A fresh database with the backend's schema applied, in a schema of its own. */
export async function freshDb(): Promise<{ sql: Sql; db: ExecutorDb }> {
  const admin = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.unsafe(`CREATE SCHEMA ${SCHEMA}`);
  await admin.end();
  const sql = postgres(DB_URL!, { max: 4, prepare: false, onnotice: () => {}, connection: { search_path: SCHEMA } });
  await applySchema(sql as never);
  return { sql, db: new ExecutorDb(sql) };
}

export async function grant(sql: Sql, owner: string, key = EXECUTOR_KEY, status = "active"): Promise<void> {
  await sql`INSERT INTO autopilot_grants (owner, session_key, status, valid_until, allowed, daily_cap) VALUES (${owner}, ${key}, ${status}, ${T + 7 * 86_400}, ${AUTOPILOT_ACTIONS}, 500000000)
    ON CONFLICT (owner) DO UPDATE SET session_key = EXCLUDED.session_key, status = EXCLUDED.status`;
}

export async function rule(sql: Sql, owner: string, r: Record<string, unknown>, route: "session" | "bot" = "session", status = "enabled"): Promise<number> {
  const rows = await sql<{ id: string }[]>`INSERT INTO autopilot_rules (owner, rule, rule_hash, status, route) VALUES (${owner}, ${sql.json(r as never)}, 'h', ${status}, ${route}) RETURNING id`;
  return Number(rows[0]!.id);
}
