import { type Address, getAddressEncoder, getBase64Encoder, type KeyPairSigner, type ReadonlyUint8Array, type Rpc, type Signature, type SolanaRpcApi } from "@solana/kit";
import type { Point } from "@tredio/autopilot";
import { Identifiers, pdas, programAccounts, readRegistry, TREDIO_PROGRAM_ADDRESS, tredio } from "@tredio/sdk";
import type { Sender } from "./send";

/**
 * What the executor reads from and sends to the chain, behind one interface so tests stub it:
 * the registry's trends (index, freshness, recent checkpoints), trading accounts (USDC, sessions,
 * the next perp number), perp positions by account and number, how a position that is gone ended
 * (from the program's events), and the three session-signed perp requests.
 */

export const INDEX_SCALE = 1e6;
export const USDC_SCALE = 1e6;
/** Perp quantities carry 18 decimals: 1e18 is one contract (1 USDC per index point). */
export const QTY_SCALE = 1e18;
/** A report this close to going stale is treated as stale: a request takes a few seconds to land. */
export const FRESH_MARGIN_SEC = 30;
const U64_MAX = (1n << 64n) - 1n;

export type TrendStatus = "active" | "cooling" | "retired";

export interface TrendView {
  identifier: string;
  number: number;
  slot: number;
  status: TrendStatus;
  /** The index now, in points (the perp's price). */
  index: number;
  /** When the index was last observed (unix seconds). */
  updatedAt: number;
  /** A session may open on it now: active, and its report is fresh with room to land. */
  tradable: boolean;
  /** A clamped move is still catching up: openings in that direction are refunded until it does. */
  catchingUp: { long: boolean; short: boolean };
  /** The registry's recent checkpoints of the index, oldest first, in points. */
  history: Point[];
}

export interface RegistryView {
  at: number;
  stalenessLimit: number;
  trends: TrendView[];
}

export interface SessionView {
  key: string;
  expires: number;
  allowed: number;
  dailyCap: bigint;
  /** USDC moved out today (UTC day `day`), 6 decimals. */
  spent: bigint;
  day: number;
}

export interface AccountView {
  address: string;
  usdc: bigint;
  /** The number the next perp request takes (its position's PDA seed). */
  perpSeq: bigint;
  openPerps: number;
  sessions: SessionView[];
}

export type PerpState = "pending_open" | "open" | "pending_close";

export interface PerpView {
  account: string;
  seq: bigint;
  trendNumber: number;
  slot: number;
  state: PerpState;
  isLong: boolean;
  leverageBps: number;
  /** USDC escrowed for a pending open, net margin once open (6 decimals). */
  margin: bigint;
  qty: bigint;
  entryIndex: bigint;
  openedAt: number;
  deadline: number;
}

/** What one of the program's events says about a perp position. */
export type PerpEventBody =
  | { kind: "requested"; close: boolean; margin: bigint }
  | { kind: "opened"; qty: bigint; margin: bigint; entryIndex: bigint; fee: bigint }
  | { kind: "refunded"; reason: number; margin: bigint }
  | { kind: "closed"; exitIndex: bigint; pnl: bigint; funding: bigint; fee: bigint; payout: bigint; retired: boolean }
  | { kind: "liquidated"; exitIndex: bigint; equity: bigint; reward: bigint };

/** A step of one perp position, from the program's events, in order. */
export type PerpEvent = { signature: string; at: number | null } & PerpEventBody;

/** Which session key signs: the executor's (accounts that granted it) or the bot's (its own account). */
export type SignerName = "executor" | "bot";

export interface OpenRequest {
  owner: string;
  seq: bigint;
  trendNumber: number;
  slot: number;
  isLong: boolean;
  /** USDC (6 decimals) escrowed, the opening fee included. */
  margin: bigint;
  leverageBps: number;
  /** Index units (6 decimals); `null` leaves it unbounded. */
  acceptableIndex: bigint;
}

export interface Chain {
  registry(nowSec: number): Promise<RegistryView>;
  account(address: string): Promise<AccountView | null>;
  /** Perp positions by account and number, null where none exists (never opened, or closed). */
  perps(keys: ReadonlyArray<{ account: string; seq: bigint }>): Promise<Array<PerpView | null>>;
  /** Every live perp position of an account (pending or open). */
  perpsOf(account: string): Promise<PerpView[]>;
  /** What happened to one position, oldest first. */
  perpEvents(account: string, seq: bigint): Promise<PerpEvent[]>;
  /** A trend's identifier by number (for positions on trends no longer in the registry). */
  identifierOf(trendNumber: number): Promise<string>;
  /** The address of a session key the executor holds, or null when it holds none by that name. */
  sessionKey(signer: SignerName): string | null;
  requestOpen(signer: SignerName, r: OpenRequest): Promise<string>;
  requestClose(signer: SignerName, r: { owner: string; seq: bigint; acceptableIndex: bigint }): Promise<string>;
  addMargin(signer: SignerName, r: { owner: string; seq: bigint; amount: bigint }): Promise<string>;
}

/** Index points to index units for an acceptable index: ceilings round down, floors up, infinity is unbounded. */
export function indexUnits(points: number, ceiling: boolean): bigint {
  if (!Number.isFinite(points)) return U64_MAX;
  if (points <= 0) return 0n;
  const units = points * INDEX_SCALE;
  return BigInt(ceiling ? Math.floor(units) : Math.ceil(units));
}

const STATE: Record<number, PerpState> = { 0: "pending_open", 1: "open", 2: "pending_close" };

const toPerp = (d: tredio.PerpPosition): PerpView => ({
  account: d.account,
  seq: d.seq,
  trendNumber: d.trendNumber,
  slot: d.slot,
  state: STATE[d.state] ?? "open",
  isLong: d.isLong,
  leverageBps: d.leverageBps,
  margin: d.margin,
  qty: d.qty,
  entryIndex: d.entryIndex,
  openedAt: Number(d.openedAt),
  deadline: Number(d.deadline),
});

const same = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) => a.length >= b.length && b.every((x, i) => a[i] === x);

/** Decodes one `Program data:` payload into a perp event of `account`/`seq`, or null. */
export function perpEventOf(bytes: ReadonlyUint8Array, account: string, seq: bigint): PerpEventBody | null {
  const mine = (d: { account: string; seq: bigint }) => d.account === account && d.seq === seq;
  if (same(bytes, tredio.PERP_REQUESTED_EVENT_DISCRIMINATOR)) {
    const d = tredio.getPerpRequestedEventDecoder().decode(bytes);
    return mine(d) ? { kind: "requested", close: d.close, margin: d.margin } : null;
  }
  if (same(bytes, tredio.POSITION_OPENED_EVENT_DISCRIMINATOR)) {
    const d = tredio.getPositionOpenedEventDecoder().decode(bytes);
    return mine(d) ? { kind: "opened", qty: d.qty, margin: d.margin, entryIndex: d.entryIndex, fee: d.fee } : null;
  }
  if (same(bytes, tredio.PERP_REFUNDED_EVENT_DISCRIMINATOR)) {
    const d = tredio.getPerpRefundedEventDecoder().decode(bytes);
    return mine(d) ? { kind: "refunded", reason: d.reason, margin: d.margin } : null;
  }
  if (same(bytes, tredio.POSITION_CLOSED_EVENT_DISCRIMINATOR)) {
    const d = tredio.getPositionClosedEventDecoder().decode(bytes);
    return mine(d) ? { kind: "closed", exitIndex: d.exitIndex, pnl: d.pnl, funding: d.funding, fee: d.fee, payout: d.payout, retired: d.retired } : null;
  }
  if (same(bytes, tredio.POSITION_LIQUIDATED_EVENT_DISCRIMINATOR)) {
    const d = tredio.getPositionLiquidatedEventDecoder().decode(bytes);
    return mine(d) ? { kind: "liquidated", exitIndex: d.exitIndex, equity: d.equity, reward: d.reward } : null;
  }
  return null;
}

export interface SolanaChainOptions {
  rpc: Rpc<SolanaRpcApi>;
  sender: Sender;
  registry: Address;
  signers: Partial<Record<SignerName, KeyPairSigner>>;
  /** How long one registry read serves later ticks (ms). */
  registryTtlMs?: number;
}

export class SolanaChain implements Chain {
  private readonly ids: Identifiers;
  private cached: { at: number; view: RegistryView } | null = null;

  constructor(private readonly o: SolanaChainOptions) {
    this.ids = new Identifiers(o.rpc);
  }

  sessionKey(signer: SignerName): string | null {
    return this.o.signers[signer]?.address ?? null;
  }

  async identifierOf(trendNumber: number): Promise<string> {
    return this.ids.get(trendNumber);
  }

  async registry(nowSec: number): Promise<RegistryView> {
    if (this.cached && Date.now() - this.cached.at < (this.o.registryTtlMs ?? 5_000)) return this.cached.view;
    const r = await readRegistry(this.o.rpc, this.o.registry, this.ids, nowSec);
    const trends: TrendView[] = r.trends.map((t) => {
      const s = r.raw.slots[t.slot]!;
      const history: Point[] = [];
      for (let k = 0; k < s.historyLen; k++) {
        const c = s.history[(s.historyHead + k) % s.history.length]!;
        history.push({ t: Number(c.at), v: Number(c.index) / INDEX_SCALE });
      }
      // The program refuses openings while the raw report is more than 1% past the clamped index in their direction.
      const raw = Number(s.raw);
      const index = Number(s.index);
      return {
        identifier: t.id,
        number: t.number,
        slot: t.slot,
        status: t.status,
        index: index / INDEX_SCALE,
        updatedAt: t.updated_at,
        tradable: t.status === "active" && nowSec - t.updated_at <= r.params.stalenessLimit - FRESH_MARGIN_SEC,
        catchingUp: { long: raw * 10_000 > index * 10_100, short: index * 10_000 > raw * 10_100 },
        history,
      };
    });
    const view = { at: nowSec, stalenessLimit: r.params.stalenessLimit, trends };
    this.cached = { at: Date.now(), view };
    return view;
  }

  async account(address: string): Promise<AccountView | null> {
    const a = await tredio.fetchMaybeTradingAccount(this.o.rpc, address as Address, { commitment: "confirmed" });
    if (!a.exists) return null;
    const d = a.data;
    return {
      address,
      usdc: d.usdc,
      perpSeq: d.perpSeq,
      openPerps: d.openPerps,
      sessions: d.sessions.filter((s) => s.key !== "11111111111111111111111111111111").map((s) => ({ key: s.key, expires: Number(s.expires), allowed: s.allowed, dailyCap: s.dailyCap, spent: s.spent, day: Number(s.day) })),
    };
  }

  async perps(keys: ReadonlyArray<{ account: string; seq: bigint }>): Promise<Array<PerpView | null>> {
    if (keys.length === 0) return [];
    const addresses = await Promise.all(keys.map((k) => pdas.perpPosition(k.account as Address, k.seq)));
    const out: Array<PerpView | null> = [];
    for (let i = 0; i < addresses.length; i += 100) {
      const got = await tredio.fetchAllMaybePerpPosition(this.o.rpc, addresses.slice(i, i + 100), { commitment: "confirmed" });
      for (const p of got) out.push(p.exists ? toPerp(p.data) : null);
    }
    return out;
  }

  async perpsOf(account: string): Promise<PerpView[]> {
    const addr = getAddressEncoder().encode(account as Address);
    const found = await programAccounts(this.o.rpc, tredio.PERP_POSITION_DISCRIMINATOR, tredio.getPerpPositionDecoder(), TREDIO_PROGRAM_ADDRESS, [{ offset: 8, bytes: addr }]);
    return found.map((p) => toPerp(p.data));
  }

  async perpEvents(account: string, seq: bigint): Promise<PerpEvent[]> {
    const position = await pdas.perpPosition(account as Address, seq);
    const sigs = await this.o.rpc.getSignaturesForAddress(position, { limit: 25, commitment: "confirmed" }).send();
    const b64 = getBase64Encoder();
    const out: PerpEvent[] = [];
    for (const s of [...sigs].reverse()) {
      if (s.err) continue;
      const t = await this.o.rpc.getTransaction(s.signature as Signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed", encoding: "json" }).send();
      for (const line of t?.meta?.logMessages ?? []) {
        if (!line.startsWith("Program data: ")) continue;
        const e = perpEventOf(b64.encode(line.slice("Program data: ".length)), account, seq);
        if (e) out.push({ ...e, signature: s.signature, at: s.blockTime === null ? null : Number(s.blockTime) });
      }
    }
    return out;
  }

  private signer(name: SignerName): KeyPairSigner {
    const s = this.o.signers[name];
    if (!s) throw new Error(`no ${name} session key is configured`);
    return s;
  }

  async requestOpen(name: SignerName, r: OpenRequest): Promise<string> {
    const signer = this.signer(name);
    const account = r.owner as Address;
    const position = await pdas.perpPosition(account, r.seq);
    const sent = await this.o.sender.send(
      signer,
      async (payer) => [
        await tredio.getRequestOpenInstructionAsync({ registry: this.o.registry, account, position, signer, payer, trendNumber: r.trendNumber, slot: r.slot, isLong: r.isLong, margin: r.margin, leverageBps: r.leverageBps, acceptableIndex: r.acceptableIndex }),
      ],
      150_000,
    );
    return sent.signature;
  }

  async requestClose(name: SignerName, r: { owner: string; seq: bigint; acceptableIndex: bigint }): Promise<string> {
    const signer = this.signer(name);
    const account = r.owner as Address;
    const position = await pdas.perpPosition(account, r.seq);
    const sent = await this.o.sender.send(signer, async () => [await tredio.getRequestCloseInstructionAsync({ registry: this.o.registry, account, position, signer, acceptableIndex: r.acceptableIndex })], 100_000);
    return sent.signature;
  }

  async addMargin(name: SignerName, r: { owner: string; seq: bigint; amount: bigint }): Promise<string> {
    const signer = this.signer(name);
    const account = r.owner as Address;
    const position = await pdas.perpPosition(account, r.seq);
    const sent = await this.o.sender.send(signer, async () => [await tredio.getAddMarginInstructionAsync({ account, position, signer, amount: r.amount })], 80_000);
    return sent.signature;
  }
}
