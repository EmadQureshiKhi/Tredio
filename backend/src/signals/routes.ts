import { channelMessage, epochOf, openSignal, sealSignal, type Signal, signalCommitment, signalMessage, viewingKey } from "@tredio/autopilot";
import type { AccountLabel } from "@tredio/sdk";
import { Hono } from "hono";
import { z } from "zod";
import { isSolanaAddress, verifyMessageSignature } from "../api/solana-auth";
import type { SignedIn, UserVars } from "../api/user-auth";
import type { SignatureLedger } from "../api/used-signatures";
import { identityOfLeader, signalInputSchema, signalLeader } from "../autopilot/rules";
import type { Sql } from "../db";
import { accessMemo, COMMIT_MEMO_PREFIX, type MemoSender, type TxFacts } from "./chain";

/**
 * Paid private trade signals. A leader opens a channel with a price, a period and a reveal delay;
 * each signal is a trade on a trend's attention perp, signed by the leader's caller key (an Ed25519
 * key, named by its base58 address). Before the API stores it, it commits the signal's hash on
 * chain in an SPL Memo transaction sent by the backend's own key, then seals the signal under that
 * week's viewing key. Anyone reads the feed; early access (the viewing keys) is bought in USDC by
 * a deposit into the leader's linked trading account, in a transaction whose memo names the leader
 * and the buyer. After the delay the API publishes each signal, and anyone can check it against its
 * memo. A follow whose leader is `signals:<identity>` copies the signals through Autopilot while the
 * follower's access lasts. The server derives the viewing keys (it sells them), so it can read every
 * signal; the memo proves when the signal was posted and that nobody changed it since.
 */

export const SIGNED_WINDOW_SEC = 300;
/** A purchase must have landed within this long before it is claimed. */
export const ACCESS_CLAIM_WINDOW_SEC = 3600;
export const MAX_SIGNALS_PER_DAY = 30;
/** The leader reads its own signals from this many weeks back. */
const LEADER_KEY_WEEKS = 8;


const identity = z.string().refine(isSolanaAddress, "an identity is an Ed25519 key's base58 address");
const signature = z.string().min(64).max(100);
const txSignature = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/, "a transaction signature");
const channelBody = z.object({
  caller: identity,
  priceUsdc: z.string().regex(/^\d{1,12}$/, "USDC in units (6 decimals)"),
  periodDays: z.number().int().min(1).max(90),
  revealDelaySec: z.number().int().min(300).max(604_800),
  issuedAt: z.number().int(),
  signature,
});
const signalBody = z.object({ caller: identity, signal: signalInputSchema, issuedAt: z.number().int(), signature });
const accessBody = z.object({ tx: txSignature });

export interface SignalsDeps {
  sql: Sql;
  /** The secret viewing keys derive from (SIGNALS_SECRET); null leaves signals off. */
  secret: Uint8Array | null;
  /** Sends the commitment memos; null leaves signals off. */
  memo: Pick<MemoSender, "send"> | null;
  /** Reads a purchase transaction back. */
  readTx: (signature: string) => Promise<TxFacts | null>;
  /** The sign-in check, given each route's scope (user-auth.ts). */
  signedIn: SignedIn;
  /** Where each accepted channel signature is spent, so a signed channel cannot be sent again to put back an older price. */
  used: SignatureLedger;
  /** The attention perp's mark (the trend's index now), stamped on each signal as the price copies are held to. */
  mark: (market: string) => Promise<number | null>;
  /** On-chain labels of trading accounts (the indexer's), so a channel the team's demo traders run says so. */
  labels?: (accounts: string[]) => Promise<Map<string, AccountLabel>>;
  now?: () => number;
}

interface ChannelRow {
  leader: string;
  handle: string | null;
  account: string | null;
  price_usdc: string;
  period_days: number;
  reveal_delay_sec: number;
}

interface SignalRow {
  id: string;
  leader: string;
  handle: string | null;
  commitment: string;
  signature: string;
  epoch: number;
  iv: string;
  ciphertext: string;
  issued_at: string;
  committed_at: string;
  commit_tx: string;
  reveal_at: string;
}

const verifies = (message: string, sig: string, id: string) => verifyMessageSignature(id, message, sig);

/** The weeks whose keys an access window opens: every epoch it overlaps, up to now. */
export function epochsBetween(fromSec: number, toSec: number): number[] {
  const out: number[] = [];
  for (let e = epochOf(fromSec); e <= epochOf(toSec); e++) out.push(e);
  return out;
}

export function signalsRoutes(d: SignalsDeps) {
  const now = d.now ?? Date.now;
  const nowSec = () => Math.floor(now() / 1000);
  const app = new Hono<UserVars>();
  const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
  const off = { error: "signals are not configured on this server" } as const;
  const on = () => d.secret !== null && d.memo !== null;

  const channel = async (leader: string) =>
    (
      await d.sql<ChannelRow[]>`
        SELECT s.leader, c.handle, c.linked_account AS account, s.price_usdc::text, s.period_days, s.reveal_delay_sec
          FROM signal_channels s JOIN callers c ON c.address = s.leader WHERE s.leader = ${leader}`
    )[0] ?? null;

  const feedItem = async (r: SignalRow, revealUpTo: number) => {
    const revealAt = Number(r.reveal_at);
    let signal: Signal | null = null;
    if (revealAt <= revealUpTo && d.secret) signal = await openSignal(await viewingKey(d.secret, r.leader, r.epoch), { iv: r.iv, ciphertext: r.ciphertext }, r.commitment).catch(() => null);
    return {
      id: Number(r.id),
      leader: r.leader,
      handle: r.handle,
      epoch: r.epoch,
      iv: r.iv,
      ciphertext: r.ciphertext,
      commitment: r.commitment,
      signature: r.signature,
      commitTx: r.commit_tx,
      issuedAt: Number(r.issued_at),
      committedAt: Number(r.committed_at),
      revealAt,
      signal,
    };
  };

  // Channels: a leader's price, period and delay, signed by its caller key; the leader must be linked to an account it is paid to.
  app.put("/signals/channel", async (c) => {
    if (!on()) return c.json(off, 503);
    const b = channelBody.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: issues(b.error) }, 400);
    if (Math.abs(nowSec() - b.data.issuedAt) > SIGNED_WINDOW_SEC || !verifies(channelMessage(b.data), b.data.signature, b.data.caller)) return c.json({ error: "bad or expired signature" }, 401);
    const linked = await d.sql<{ linked_account: string | null }[]>`SELECT linked_account FROM callers WHERE address = ${b.data.caller}`;
    if (!linked[0]?.linked_account) return c.json({ error: "link this identity to your account first: signals are paid to it and committed from it" }, 409);
    if (BigInt(b.data.priceUsdc) <= 0n) return c.json({ error: "the price must be above zero" }, 400);
    if (!(await d.used.spend(b.data.signature, b.data.issuedAt + SIGNED_WINDOW_SEC))) return c.json({ error: "this channel change was already applied; sign a new one" }, 409);
    await d.sql`
      INSERT INTO signal_channels (leader, price_usdc, period_days, reveal_delay_sec) VALUES (${b.data.caller}, ${b.data.priceUsdc}, ${b.data.periodDays}, ${b.data.revealDelaySec})
      ON CONFLICT (leader) DO UPDATE SET price_usdc = EXCLUDED.price_usdc, period_days = EXCLUDED.period_days, reveal_delay_sec = EXCLUDED.reveal_delay_sec, updated_at = now()`;
    return c.json({ channel: await channel(b.data.caller) });
  });

  app.get("/signals/channels", async (c) => {
    if (!on()) return c.json(off, 503);
    const rows = await d.sql<(ChannelRow & { signals: number; last: string | null })[]>`
      SELECT s.leader, c.handle, c.linked_account AS account, s.price_usdc::text, s.period_days, s.reveal_delay_sec,
             count(g.id) FILTER (WHERE g.hidden_at IS NULL)::int AS signals, max(g.issued_at)::text AS last
        FROM signal_channels s JOIN callers c ON c.address = s.leader LEFT JOIN signals g ON g.leader = s.leader
       GROUP BY s.leader, c.handle, c.linked_account ORDER BY max(g.issued_at) DESC NULLS LAST LIMIT 100`;
    const accounts = [...new Set(rows.flatMap((r) => (r.account ? [r.account] : [])))];
    const labels = d.labels && accounts.length ? await d.labels(accounts) : new Map<string, AccountLabel>();
    return c.json({ channels: rows.map((r) => ({ ...r, label: r.account ? (labels.get(r.account) ?? 0) : 0, leaderId: signalLeader(r.leader), last: r.last === null ? null : Number(r.last) })) });
  });

  // A signal: the caller signs it, the API commits its hash in a memo, then stamps the mark and seals it.
  app.post("/signals", async (c) => {
    if (!on()) return c.json(off, 503);
    const b = signalBody.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: issues(b.error) }, 400);
    const ch = await channel(b.data.caller);
    if (!ch?.account) return c.json({ error: "open a signals channel first" }, 409);
    const s = b.data.signal;
    const fields = { kind: s.kind, market: s.market, side: s.side, marginUsdc: s.kind === "open" ? s.marginUsdc! : null, leverage: s.kind === "open" ? s.leverage! : null, note: s.note ?? "", issuedAt: b.data.issuedAt };
    if (Math.abs(nowSec() - fields.issuedAt) > SIGNED_WINDOW_SEC || !verifies(await signalMessage(b.data.caller, fields), b.data.signature, b.data.caller)) return c.json({ error: "bad or expired signature" }, 401);
    const today = await d.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM signals WHERE leader = ${b.data.caller} AND issued_at > ${nowSec() - 86_400}`;
    if ((today[0]?.n ?? 0) >= MAX_SIGNALS_PER_DAY) return c.json({ error: `at most ${MAX_SIGNALS_PER_DAY} signals a day` }, 429);
    const commitment = await signalCommitment(b.data.caller, fields);
    // A memo costs a fee: a signal already taken is refused before one is sent.
    if ((await d.sql`SELECT 1 FROM signals WHERE commitment = ${commitment}`).length > 0) return c.json({ error: "this signal was already taken" }, 409);
    const price = await d.mark(s.market);
    if (!price || !(price > 0)) return c.json({ error: `${s.market} has no live attention perp right now` }, 409);
    let commit: { signature: string; at: number };
    try {
      commit = await d.memo!.send(COMMIT_MEMO_PREFIX + commitment);
    } catch (e) {
      return c.json({ error: `could not commit the signal on chain: ${(e as Error).message.slice(0, 120)}` }, 502);
    }
    const signal: Signal = { leader: b.data.caller, ...fields, price };
    const epoch = epochOf(fields.issuedAt);
    const box = await sealSignal(await viewingKey(d.secret!, b.data.caller, epoch), signal, commitment);
    const revealAt = commit.at + ch.reveal_delay_sec;
    const rows = await d.sql<{ id: string }[]>`
      INSERT INTO signals (leader, commitment, signature, epoch, iv, ciphertext, issued_at, committed_at, commit_tx, reveal_at)
      VALUES (${b.data.caller}, ${commitment}, ${b.data.signature}, ${epoch}, ${box.iv}, ${box.ciphertext}, ${fields.issuedAt}, ${commit.at}, ${commit.signature}, ${revealAt})
      ON CONFLICT DO NOTHING RETURNING id`;
    if (!rows[0]) return c.json({ error: "this signal was already taken" }, 409);
    return c.json({ signal: { id: Number(rows[0].id), commitment, commitTx: commit.signature, committedAt: commit.at, revealAt, epoch } }, 201);
  });

  // The feed: every signal, sealed; revealed ones also in the clear. Viewing keys open the rest.
  app.get("/signals", async (c) => {
    if (!on()) return c.json(off, 503);
    const leader = c.req.query("leader");
    if (leader !== undefined && !identity.safeParse(leader).success) return c.json({ error: "leader: an identity" }, 400);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    const rows = await d.sql<SignalRow[]>`
      SELECT g.id, g.leader, c.handle, g.commitment, g.signature, g.epoch, g.iv, g.ciphertext, g.issued_at, g.committed_at, g.commit_tx, g.reveal_at
        FROM signals g JOIN callers c ON c.address = g.leader
       WHERE g.hidden_at IS NULL ${leader ? d.sql`AND g.leader = ${leader}` : d.sql``}
       ORDER BY g.issued_at DESC LIMIT ${limit}`;
    const t = nowSec();
    return c.json({ now: t, signals: await Promise.all(rows.map((r) => feedItem(r, t))) });
  });

  // Viewing keys for the signed-in account: the weeks its access covers, or the leader's own. They
  // open paid signals, so only a key with the account scope receives them.
  app.get("/signals/:leader/keys", d.signedIn("account"), async (c) => {
    if (!on()) return c.json(off, 503);
    const leader = c.req.param("leader");
    if (!identity.safeParse(leader).success) return c.json({ error: "leader: an identity" }, 400);
    const ch = await channel(leader);
    if (!ch) return c.json({ error: "no such channel" }, 404);
    const user = c.get("user");
    const t = nowSec();
    let epochs: number[];
    let expiresAt: number | null;
    if (user === ch.account) {
      epochs = epochsBetween(t - LEADER_KEY_WEEKS * 7 * 86_400, t);
      expiresAt = null;
    } else {
      const access = await d.sql<{ starts_at: string; expires_at: string }[]>`SELECT starts_at, expires_at FROM signal_access WHERE buyer = ${user} AND leader = ${leader} AND expires_at > ${t} ORDER BY expires_at DESC`;
      if (access.length === 0) return c.json({ error: "no early access to this channel", priceUsdc: ch.price_usdc, payTo: ch.account, memo: accessMemo(leader, user) }, 402);
      epochs = [...new Set(access.flatMap((a) => epochsBetween(Number(a.starts_at), Math.min(Number(a.expires_at), t))))];
      expiresAt = Math.max(...access.map((a) => Number(a.expires_at)));
    }
    const secret = d.secret!;
    return c.json({ leader, expiresAt, keys: await Promise.all(epochs.map(async (epoch) => ({ epoch, key: await viewingKey(secret, leader, epoch) }))) });
  });

  app.get("/signals/:leader/access", d.signedIn("read"), async (c) => {
    if (!on()) return c.json(off, 503);
    const leader = c.req.param("leader");
    const rows = await d.sql<{ expires_at: string }[]>`SELECT max(expires_at)::text AS expires_at FROM signal_access WHERE buyer = ${c.get("user")} AND leader = ${leader}`;
    const expiresAt = rows[0]?.expires_at ? Number(rows[0].expires_at) : null;
    return c.json({ leader, expiresAt, active: expiresAt !== null && expiresAt > nowSec() });
  });

  // Early access: a deposit of the price into the leader's account, in a transaction whose memo names the leader and the buyer.
  app.post("/signals/:leader/access", d.signedIn("account"), async (c) => {
    if (!on()) return c.json(off, 503);
    const leader = c.req.param("leader");
    if (!identity.safeParse(leader).success) return c.json({ error: "leader: an identity" }, 400);
    const b = accessBody.safeParse(await c.req.json().catch(() => null));
    if (!b.success) return c.json({ error: issues(b.error) }, 400);
    const ch = await channel(leader);
    if (!ch?.account) return c.json({ error: "no such channel" }, 404);
    const buyer = c.get("user");
    if (buyer === ch.account) return c.json({ error: "a leader reads its own signals without buying" }, 400);
    let tx: TxFacts | null;
    try {
      tx = await d.readTx(b.data.tx);
    } catch (e) {
      return c.json({ error: `could not read the payment: ${(e as Error).message.slice(0, 120)}` }, 502);
    }
    if (!tx) return c.json({ error: "the payment transaction is not confirmed yet; try again in a few seconds" }, 409);
    const memo = accessMemo(leader, buyer);
    const paid = tx.ok && tx.memos.includes(memo) ? tx.deposits.filter((x) => x.account === ch.account).reduce((a, x) => a + x.amount, 0n) : 0n;
    if (paid < BigInt(ch.price_usdc)) return c.json({ error: `the transaction is not a deposit of ${ch.price_usdc} USDC units into ${ch.account} with memo ${memo}` }, 400);
    if (tx.at === null || tx.at < nowSec() - ACCESS_CLAIM_WINDOW_SEC) return c.json({ error: "that payment is more than an hour old" }, 400);
    // A renewal starts where the current access ends.
    const current = await d.sql<{ e: string | null }[]>`SELECT max(expires_at)::text AS e FROM signal_access WHERE buyer = ${buyer} AND leader = ${leader}`;
    const startsAt = Math.max(nowSec(), current[0]?.e ? Number(current[0].e) : 0);
    const expiresAt = startsAt + ch.period_days * 86_400;
    const rows = await d.sql<{ id: string }[]>`
      INSERT INTO signal_access (buyer, leader, starts_at, expires_at, amount, payment_tx) VALUES (${buyer}, ${leader}, ${startsAt}, ${expiresAt}, ${paid.toString()}, ${b.data.tx})
      ON CONFLICT (payment_tx) DO NOTHING RETURNING id`;
    if (!rows[0]) return c.json({ error: "this payment was already used" }, 409);
    return c.json({ leader, startsAt, expiresAt }, 201);
  });

  return app;
}

/** A stored signal in the clear, with the week's key (admin moderation reads signals this way). */
export async function openStoredSignal(secret: Uint8Array, s: { leader: string; epoch: number; iv: string; ciphertext: string; commitment: string }): Promise<Signal> {
  return openSignal(await viewingKey(secret, s.leader, s.epoch), { iv: s.iv, ciphertext: s.ciphertext }, s.commitment);
}

/** Whether `follower` holds early access to `leader` (`signals:<identity>`) right now: what copying its signals needs. */
export async function signalAccessActive(sql: Sql, follower: string, leader: string, nowSec: number): Promise<boolean> {
  const id = identityOfLeader(leader);
  if (!id) return false;
  const rows = await sql`SELECT 1 FROM signal_access WHERE buyer = ${follower} AND leader = ${id} AND expires_at > ${nowSec} LIMIT 1`;
  return rows.length > 0;
}

/** Pauses follows of signal channels whose follower's early access ended; a renewal and a new follow resume copying. */
export async function pauseLapsedSignalFollows(sql: Sql, nowSec: number): Promise<number> {
  const rows = await sql`
    UPDATE follows f SET status = 'paused', status_reason = 'Your early access to these signals ended: renew it to keep copying them.', updated_at = now()
     WHERE f.status = 'active' AND f.leader LIKE 'signals:%'
       AND NOT EXISTS (SELECT 1 FROM signal_access a WHERE a.buyer = f.follower AND 'signals:' || a.leader = f.leader AND a.expires_at > ${nowSec})
     RETURNING f.id`;
  return rows.length;
}
