import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  fetchAddressesForLookupTables,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
  isAddress,
  pipe,
  type Rpc,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type SolanaRpcApi,
} from "@solana/kit";
import {
  BLINK_KINDS,
  BLINK_MAX_USDC,
  BLINK_MIN_USDC,
  blinkAcceptableIndex,
  type BlinkHoldings,
  blinkInstructions,
  type BlinkKind,
  blinkOrder,
  blinkTick,
  faucet,
  type FairParams,
  fairParamsFloat,
  fairPrices,
  fetchFairParams,
  PAUSE,
  pdas,
  planBlinkFunding,
  tredio,
  walletUsdcAccount,
} from "@tredio/sdk";
import { type Context, Hono, type MiddlewareHandler } from "hono";

/**
 * Solana Actions (Blinks) for every live trend: a link to a trend, unfurled by a Blink client (Dialect's,
 * a wallet's), shows its attention index and buttons that trade it from the visitor's own wallet in one
 * transaction (SDK `blinkInstructions`). Spec: solana-developers/solana-actions, actions-spec v2.3.
 *
 *   GET  /v1/actions/trend/:identifier                       the trend, its prices and the buttons
 *   POST /v1/actions/trend/:identifier/:kind?amount=5        { account } -> the transaction to sign (kind: up, down, long, short)
 *   POST /v1/actions/trend/:identifier/:kind/done?...        { account, signature } -> what the trade left the wallet holding
 *
 * The wallet signs and pays; Tredio's sponsor signs nothing here (SDK blink.ts says why). Each
 * transaction is simulated before it is handed out, so a trade that would fail says why instead.
 */

/** Any origin, and the headers Blink clients send and read (the reference ACTIONS_CORS_HEADERS). */
export const ACTIONS_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "access-control-expose-headers": "X-Action-Version, X-Blockchain-Ids",
};
/** The spec version the answers follow, and the chain (CAIP-2) they act on. */
export const ACTION_VERSION = "2.3";
export const BLOCKCHAIN_IDS: Record<"devnet" | "mainnet", string> = {
  devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  mainnet: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};
/** The fixed buttons: Up or Down for 5 USDC, a 2x perp with 10 USDC of margin. */
const QUICK = { up: 5, down: 5, long: 10, short: 10 } as const;
const DAY = 86_400;
/** The top of the method's 0 to 100 scale (raw units): a series opened there has an Up that cannot win. */
const SCALE_TOP = 100_000_000n;
const MAX_TX_BYTES = 1_232;
/** The config's pause bit for perp opens (programs/tredio/src/state.rs `pause::PERPS`): it stops `request_open` only; closes, liquidations and settlement go on. */
export const PAUSE_PERPS = PAUSE.PERPS;

export interface BlinkTrend {
  identifier: string;
  name: string;
  number: number;
  slot: number | null;
  status: string;
  /** Index points (0 to 100). */
  index: number;
  updatedAt: number;
}

export interface BlinkSeries {
  id: bigint;
  address: Address;
  market: Address | null;
  expiry: number;
  openedAt: number;
  /** Raw index units (6 decimals). */
  openingIndex: bigint;
}

/** What the routes read from the chain; the server reads Solana, tests give fixed answers. */
export interface BlinkChain {
  trend(identifier: string): Promise<BlinkTrend | null>;
  /** The fair-value model's parameters the registry holds (set_fair_params; the defaults before it is set). */
  fairParams(): Promise<FairParams>;
  /** The newest 24-hour series of a trend, or null. */
  daySeries(trendNumber: number): Promise<BlinkSeries | null>;
  /** The best (lowest) ask of each side, in ticks, or null when nobody sells it. */
  bestAsks(market: Address): Promise<{ up: number | null; down: number | null }>;
  holdings(wallet: Address): Promise<BlinkHoldings & { lamports: bigint }>;
  blockhash(): Promise<{ blockhash: string; lastValidBlockHeight: bigint }>;
  /** Simulates a wire transaction (no signature check); the program's error name and the last logs on failure. */
  simulate(wire: string): Promise<{ error: string | null; logs: string[] }>;
  /**
   * Waits up to `ms` for a signature to confirm: "ok", the failure, or "pending"; "unknown" when Solana
   * shows no such transaction within `unseenMs` (a wallet's callback comes seconds after its send).
   */
  confirmation(signature: string, ms: number, unseenMs: number): Promise<"ok" | "pending" | "unknown" | { error: string }>;
  position(account: Address, seriesId: bigint): Promise<{ up: bigint; down: bigint } | null>;
  perpRequest(account: Address, seq: bigint): Promise<{ state: string; isLong: boolean; margin: bigint } | null>;
  lookupTable(): Promise<Parameters<typeof compressTransactionMessageUsingAddressLookupTables>[1] | null>;
  /** The program config's pause bits (`PAUSE_PERPS` and the rest). */
  paused(): Promise<number>;
}

export interface BlinkDeps {
  chain: BlinkChain;
  cluster: "devnet" | "mainnet";
  registry: Address;
  usdcMint: Address;
  /** The app's origin (icons and links): https://app.tredio.bid. */
  appUrl: string;
  now?: () => number;
  /** Rate limits per caller (the API's per-IP limiter), ahead of anything that reads the chain. */
  limit?: MiddlewareHandler;
  /** A caller's daily limit on completion callbacks, each of which reads a signature's status for a while. */
  doneLimit?: MiddlewareHandler;
}

/** How long a completion callback looks for a transaction Solana does not show at all (a forged or never-sent signature). */
export const BLINK_UNSEEN_MS = 6_000;

type ActionError = { message: string };
const err = (c: Context, message: string, status: 400 | 403 | 404 | 422 | 429 | 500 | 503 = 400) => c.json<ActionError>({ message }, status);
const points = (n: number) => n.toFixed(2);
const cents = (tick: number) => `${Math.round(tick / 10)}¢`;
const usdc = (raw: bigint) => (Number(raw) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
const utc = (sec: number) => new Date(sec * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

/** The amount a request names, in raw USDC, within the Blink's limits; null when it is not one. */
export function blinkAmount(raw: string | undefined): bigint | null {
  if (!raw || !/^\d{1,4}(\.\d{1,2})?$/.test(raw.trim())) return null;
  const n = Number(raw);
  if (!(n >= BLINK_MIN_USDC && n <= BLINK_MAX_USDC)) return null;
  return BigInt(Math.round(n * 100)) * 10_000n;
}

/** A Solana program error in a simulation, by name where the Tredio or faucet program defines it. */
export function programErrorName(err: unknown): string | null {
  const ix = (err as { InstructionError?: [number, unknown] } | null)?.InstructionError;
  const custom = ix && typeof ix[1] === "object" && ix[1] !== null ? (ix[1] as { Custom?: number | bigint }).Custom : undefined;
  if (custom === undefined) return ix ? String(ix[1]) : err ? JSON.stringify(err, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : null;
  const code = Number(custom);
  try {
    return tredio.getTredioErrorMessage(code as never) || faucet.getTredioFaucetErrorMessage(code as never) || `error ${code}`;
  } catch {
    return `error ${code}`;
  }
}

export function blinkRoutes(d: BlinkDeps): Hono {
  const app = new Hono();
  const now = () => Math.floor((d.now ?? Date.now)() / 1000);
  const headers = { ...ACTIONS_CORS, "x-action-version": ACTION_VERSION, "x-blockchain-ids": BLOCKCHAIN_IDS[d.cluster] };
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS") return new Response(null, { status: 204, headers });
    await next();
    // A refusal from the limiter, in the spec's error shape.
    if (c.res.status === 429) {
      const wait = c.res.headers.get("retry-after") ?? "60";
      const when = Number(wait) > 120 ? "later today" : "in a minute";
      c.res = new Response(JSON.stringify({ message: `Too many requests from here; try again ${when}.` }), { status: 429, headers: { "content-type": "application/json", "retry-after": wait } });
    }
    for (const [k, v] of Object.entries(headers)) c.res.headers.set(k, v);
  });
  if (d.limit) app.use("*", d.limit);

  const icon = (identifier: string) => `${d.appUrl}/t/${encodeURIComponent(identifier)}/blink-image`;
  const page = (identifier: string) => `${d.appUrl}/t/${encodeURIComponent(identifier)}`;
  const base = (identifier: string) => `/v1/actions/trend/${encodeURIComponent(identifier)}`;

  /** What a trend's Blink offers now, or why it offers nothing. */
  async function offer(identifier: string) {
    const trend = await d.chain.trend(identifier);
    if (!trend) return { trend: null, series: null, asks: null, perps: false, perpsPaused: false } as const;
    const live = trend.status === "Active" || trend.status === "Cooling";
    const [series, paused] = live ? await Promise.all([d.chain.daySeries(trend.number), d.chain.paused()]) : [null, 0];
    // A series opened at the top of the scale is left out: its Up can never win (the program opens none there now).
    const open = series && series.market && series.expiry > now() + 120 && series.openingIndex < SCALE_TOP ? series : null;
    const asks = open?.market ? await d.chain.bestAsks(open.market) : null;
    // Perp opens are offered only with a slot and while the program takes them (the admin may pause them alone).
    const perpsPaused = (paused & PAUSE_PERPS) !== 0;
    return { trend, series: open, asks, perps: trend.slot !== null && !perpsPaused, perpsPaused } as const;
  }

  app.get("/trend/:identifier", async (c) => {
    const identifier = c.req.param("identifier").toLowerCase();
    const { trend, series, asks, perps, perpsPaused } = await offer(identifier);
    if (!trend) return err(c, "Tredio has no trend by that name.", 404);
    const title = `${trend.name}: attention ${points(trend.index)}`;
    const live = trend.status === "Active" || trend.status === "Cooling";
    if (!live) {
      return c.json({ type: "action", icon: icon(trend.identifier), title, label: "Retired", disabled: true, description: `${trend.name} is no longer a live trend on Tredio; it retired at ${points(trend.index)}.`, links: { actions: [{ type: "external-link", label: "Open on Tredio", href: page(trend.identifier) }] } });
    }
    const opening = series ? Number(series.openingIndex) / 1e6 : trend.index;
    const fair = series ? fairPrices(trend.index, opening, Math.max(0, series.expiry - now()), await d.chain.fairParams()) : null;
    const price = (side: "up" | "down") => {
      const ask = asks?.[side] ?? null;
      return ask !== null ? cents(ask) : fair ? `about ${Math.round(fair[side] * 100)}¢` : "no seller yet";
    };
    const question = series ? `Will attention on ${trend.name} be above ${points(opening)} at ${utc(series.expiry)}? Up pays 1 USDC if it is, Down if it is not. Up ${price("up")}, Down ${price("down")}.` : `${trend.name}'s next 24-hour series has not opened yet.`;
    const perp = perps ? " Or trade the index itself with a 2x attention perp, filled at the next oracle report." : perpsPaused && trend.slot !== null ? " New attention perps are paused for now; open ones still close and settle." : "";
    const description = `${question}${perp} Solana devnet: test USDC comes from Tredio's faucet, and your wallet pays the network fee.`;
    const actions: Array<Record<string, unknown>> = [];
    if (series) {
      actions.push({ type: "transaction", label: `Up ${QUICK.up} USDC`, href: `${base(trend.identifier)}/up?amount=${QUICK.up}` });
      actions.push({ type: "transaction", label: `Down ${QUICK.down} USDC`, href: `${base(trend.identifier)}/down?amount=${QUICK.down}` });
    }
    if (perps) {
      actions.push({ type: "transaction", label: `Long 2x · ${QUICK.long} USDC`, href: `${base(trend.identifier)}/long?amount=${QUICK.long}` });
      actions.push({ type: "transaction", label: `Short 2x · ${QUICK.short} USDC`, href: `${base(trend.identifier)}/short?amount=${QUICK.short}` });
    }
    const kinds = [...(series ? ["up", "down"] : []), ...(perps ? ["long", "short"] : [])];
    if (kinds.length > 0) {
      actions.push({
        type: "transaction",
        label: "Trade",
        href: `${base(trend.identifier)}/{kind}?amount={amount}`,
        parameters: [
          { name: "kind", label: perps ? (series ? "Up, Down, Long or Short" : "Long or Short") : "Up or Down", type: "select", required: true, options: kinds.map((k) => ({ label: k === "up" ? "Up" : k === "down" ? "Down" : k === "long" ? "Long 2x" : "Short 2x", value: k })) },
          { name: "amount", label: `USDC (${BLINK_MIN_USDC} to ${BLINK_MAX_USDC})`, type: "number", required: true, min: BLINK_MIN_USDC, max: BLINK_MAX_USDC },
        ],
      });
    }
    return c.json({ type: "action", icon: icon(trend.identifier), title, description, label: "Trade", links: { actions } });
  });

  app.post("/trend/:identifier/:kind", async (c) => {
    const identifier = c.req.param("identifier").toLowerCase();
    const kind = c.req.param("kind") as BlinkKind;
    if (!(BLINK_KINDS as readonly string[]).includes(kind)) return err(c, "Choose Up, Down, Long or Short.");
    const amount = blinkAmount(c.req.query("amount"));
    if (amount === null) return err(c, `Choose an amount from ${BLINK_MIN_USDC} to ${BLINK_MAX_USDC} USDC.`);
    const body = (await c.req.json().catch(() => null)) as { account?: unknown } | null;
    const account = typeof body?.account === "string" && isAddress(body.account) ? address(body.account) : null;
    if (!account) return err(c, "The request names no wallet (account).");

    const { trend, series, asks, perps, perpsPaused } = await offer(identifier);
    if (!trend) return err(c, "Tredio has no trend by that name.", 404);
    if (trend.status !== "Active" && trend.status !== "Cooling") return err(c, `${trend.name} is no longer a live trend.`, 422);
    // While the program refuses perp opens, so does the Blink, before it reads anything else.
    if ((kind === "long" || kind === "short") && perpsPaused) return err(c, `New attention perps are paused on Tredio for now; open ones still close and settle. ${series ? `Up and Down on ${trend.name} still trade.` : `Try again later, or open ${page(trend.identifier)}.`}`, 422);
    const holdings = await d.chain.holdings(account);
    const wallet = createNoopSigner(account);
    let trade: Parameters<typeof blinkInstructions>[0]["trade"];
    let need: bigint;
    let message: string;
    let next: string;
    if (kind === "up" || kind === "down") {
      if (!series?.market) return err(c, `${trend.name}'s 24-hour series is not open right now; try again after the next one opens.`, 422);
      const tick = blinkTick(asks?.[kind] ?? null);
      if (tick === null) return err(c, `Nobody is selling ${kind === "up" ? "Up" : "Down"} on ${trend.name} right now; try the other side${perps ? " or a perp" : ""}.`, 422);
      const order = blinkOrder(amount, tick);
      if (order.size === 0n) return err(c, "That amount buys less than one lot at this price.");
      trade = { kind, series: { id: series.id, address: series.address, market: series.market }, tick, size: order.size };
      need = order.cost;
      message = `Buys ${kind === "up" ? "Up" : "Down"} on ${trend.name} with up to ${usdc(order.cost)} USDC, at most ${cents(tick)} each. It fills against the book now; what does not fill stays in your Tredio account.`;
      next = `${base(trend.identifier)}/${kind}/done?series=${series.id}`;
    } else {
      if (trend.slot === null) return err(c, `${trend.name} has no perp market right now.`, 422);
      const seq = holdings.account?.perpSeq ?? 0n;
      const index = BigInt(Math.round(trend.index * 1e6));
      trade = { kind, trendNumber: trend.number, slot: trend.slot, perpSeq: seq, margin: amount, acceptableIndex: blinkAcceptableIndex(kind === "long", index) };
      need = amount;
      message = `Requests a 2x ${kind} on ${trend.name}'s attention with ${usdc(amount)} USDC of margin. It fills at the next oracle report (within about a minute) if the index is within 5% of ${points(trend.index)}; otherwise the margin comes back.`;
      next = `${base(trend.identifier)}/${kind}/done?seq=${seq}`;
    }
    const funding = planBlinkFunding(need, holdings);
    if ("error" in funding) return err(c, funding.error, 422);
    // Rent for a new account and position, plus fees: the wallet pays them (about 0.01 SOL the first time).
    if (holdings.lamports < (funding.open ? 8_000_000n : 2_500_000n)) {
      return err(c, `This wallet needs a little devnet SOL for the network fee${funding.open ? " and its new Tredio account's rent (about 0.01 SOL)" : ""}: faucet.solana.com gives some.`, 422);
    }
    if (funding.open) message += " First it opens your Tredio account, owned by this wallet.";
    if (funding.drip > 0n) message += ` It draws ${usdc(funding.drip)} test USDC from the faucet into your wallet and deposits the ${usdc(funding.deposit)} USDC the trade needs.`;
    else if (funding.deposit > 0n) message += ` It deposits ${usdc(funding.deposit)} USDC from your wallet.`;

    const ixs = await blinkInstructions({ wallet, registry: d.registry, usdcMint: d.usdcMint, funding, trade });
    const { blockhash, lastValidBlockHeight } = await d.chain.blockhash();
    let msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(wallet, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash as never, lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    let tx = compileTransaction(msg);
    if (getTransactionEncoder().encode(tx).length > MAX_TX_BYTES) {
      // Too many accounts for one transaction: the deployment's lookup table names Tredio's own.
      const table = await d.chain.lookupTable();
      if (table) {
        msg = compressTransactionMessageUsingAddressLookupTables(msg, table) as typeof msg;
        tx = compileTransaction(msg);
      }
      if (getTransactionEncoder().encode(tx).length > MAX_TX_BYTES) return err(c, "This trade does not fit one transaction; open it in the app instead.", 422);
    }
    const wire = getBase64EncodedWireTransaction(tx);
    const sim = await d.chain.simulate(wire);
    if (sim.error) return err(c, `This trade would fail now (${sim.error}). Try again in a moment, or open ${page(trend.identifier)}.`, 422);
    return c.json({ type: "transaction", transaction: wire, message, links: { next: { type: "post", href: next } } });
  });

  app.post("/trend/:identifier/:kind/done", d.doneLimit ?? ((_, next) => next()), async (c) => {
    const identifier = c.req.param("identifier").toLowerCase();
    const kind = c.req.param("kind") as BlinkKind;
    const body = (await c.req.json().catch(() => null)) as { account?: unknown; signature?: unknown } | null;
    const account = typeof body?.account === "string" && isAddress(body.account) ? address(body.account) : null;
    const signature = typeof body?.signature === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(body.signature) ? body.signature : null;
    if (!account || !signature || !(BLINK_KINDS as readonly string[]).includes(kind)) return err(c, "The callback names no wallet or signature.");
    const trend = await d.chain.trend(identifier);
    const name = trend?.name ?? identifier;
    const done = (title: string, description: string) => c.json({ type: "completed", icon: icon(trend?.identifier ?? identifier), title, description, label: "Done" });
    // A signature Solana does not show within a few seconds is not waited on for long: anyone may post one.
    const state = await d.chain.confirmation(signature, 20_000, BLINK_UNSEEN_MS);
    if (typeof state === "object") return done("The trade did not go through", `Solana refused the transaction (${state.error}); nothing moved. Open ${page(trend?.identifier ?? identifier)} to try in the app.`);
    if (state === "pending" || state === "unknown") return done("Sent", `Your transaction is on its way (${signature.slice(0, 8)}...). Your Tredio account shows it once it lands: ${d.appUrl}/portfolio`);
    const tradingAccount = await pdas.walletAccount(account);
    if (kind === "up" || kind === "down") {
      const seriesId = c.req.query("series");
      const pos = seriesId && /^\d{1,19}$/.test(seriesId) ? await d.chain.position(tradingAccount, BigInt(seriesId)) : null;
      const held = pos ? (kind === "up" ? pos.up : pos.down) : 0n;
      if (held === 0n) return done("Nothing filled", `The book had nothing at your price when the transaction landed; your USDC stayed in your Tredio account. See ${d.appUrl}/portfolio`);
      return done(`You hold ${(Number(held) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 3 })} ${kind === "up" ? "Up" : "Down"}`, `On ${name}'s 24-hour series: each pays 1 USDC if it settles your way. Sell any time on Tredio: ${d.appUrl}/portfolio`);
    }
    const seq = c.req.query("seq");
    const req = seq && /^\d{1,19}$/.test(seq) ? await d.chain.perpRequest(tradingAccount, BigInt(seq)) : null;
    if (!req) return done("Requested", `Your 2x ${kind} on ${name} fills at the next oracle report. Follow it at ${d.appUrl}/portfolio`);
    return done(req.state === "pending-open" ? `${kind === "long" ? "Long" : "Short"} 2x requested` : `${kind === "long" ? "Long" : "Short"} 2x open`, `${usdc(req.margin)} USDC of margin on ${name}'s attention; ${req.state === "pending-open" ? "it fills at the next oracle report, within about a minute" : "it is open now"}. Close it any time on Tredio: ${d.appUrl}/portfolio`);
  });

  return app;
}

/** The chain reads the routes need, from Solana through the API's RPC. */
export class SolanaBlinkChain implements BlinkChain {
  private tableCache: { at: number; table: Awaited<ReturnType<typeof fetchAddressesForLookupTables>> } | null = null;
  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly o: { trends: () => Promise<Array<{ identifier: string; number: number; slot: number | null; status: string; index: number; updatedAt: number }>>; name: (identifier: string) => Promise<string>; usdcMint: Address; lookupTable: Address | null; faucetDailyLimit: bigint; config: Address; registry: Address },
    private readonly now: () => number = Date.now,
  ) {}

  private fairCache: { at: number; params: FairParams } | null = null;
  /** The registry's fair-value parameters, read at most every minute. */
  async fairParams(): Promise<FairParams> {
    if (this.fairCache && this.now() - this.fairCache.at < 60_000) return this.fairCache.params;
    const params = fairParamsFloat(await fetchFairParams(this.rpc, this.o.registry));
    this.fairCache = { at: this.now(), params };
    return params;
  }

  private pausedCache: { at: number; bits: number } | null = null;
  /** The config's pause bits, read at most every 30 seconds (a Blink client may poll the GET). */
  async paused(): Promise<number> {
    if (this.pausedCache && this.now() - this.pausedCache.at < 30_000) return this.pausedCache.bits;
    const bits = (await tredio.fetchConfig(this.rpc, this.o.config, { commitment: "confirmed" })).data.paused;
    this.pausedCache = { at: this.now(), bits };
    return bits;
  }

  async trend(identifier: string): Promise<BlinkTrend | null> {
    const all = await this.o.trends();
    const live = (t: { status: string }) => t.status === "Active" || t.status === "Cooling";
    // The exact listing, else the topic's live listing (topic:x when topic:x.2 is the live one).
    const base = identifier.replace(/\.([2-9])$/, "");
    const t = all.find((x) => x.identifier === identifier) ?? all.filter((x) => x.identifier.replace(/\.([2-9])$/, "") === base).sort((a, b) => Number(live(b)) - Number(live(a)) || b.number - a.number)[0];
    if (!t) return null;
    return { identifier: t.identifier, name: await this.o.name(t.identifier), number: t.number, slot: t.slot, status: t.status, index: t.index, updatedAt: t.updatedAt };
  }

  async daySeries(trendNumber: number): Promise<BlinkSeries | null> {
    const head = await tredio.fetchMaybeSeriesHead(this.rpc, await pdas.head(trendNumber, DAY), { commitment: "confirmed" });
    if (!head.exists) return null;
    const addr = await pdas.series(head.data.latest);
    const s = await tredio.fetchMaybeSeries(this.rpc, addr, { commitment: "confirmed" });
    if (!s.exists) return null;
    const market = s.data.market === "11111111111111111111111111111111" ? null : s.data.market;
    return { id: s.data.id, address: addr, market, expiry: Number(s.data.expiry), openedAt: Number(s.data.openedAt), openingIndex: s.data.openingIndex };
  }

  async bestAsks(market: Address) {
    const m = (await tredio.fetchMarket(this.rpc, market, { commitment: "confirmed" })).data;
    // Books are stored best-last (book.rs): 1 Up asks, 3 Down asks.
    const best = (i: number) => (m.len[i]! > 0 ? m.books[i]![m.len[i]! - 1]!.tick : null);
    return { up: best(1), down: best(3) };
  }

  async holdings(wallet: Address) {
    const [acct, ata, claim, lamports] = await Promise.all([
      tredio.fetchMaybeTradingAccount(this.rpc, await pdas.walletAccount(wallet), { commitment: "confirmed" }),
      walletUsdcAccount(wallet, this.o.usdcMint).then((a) =>
        this.rpc
          .getTokenAccountBalance(a, { commitment: "confirmed" })
          .send()
          .then((r) => BigInt(r.value.amount))
          // No token account yet: nothing in the wallet.
          .catch(() => 0n),
      ),
      faucet.fetchMaybeClaim(this.rpc, await pdas.faucetClaim(wallet), { commitment: "confirmed" }),
      this.rpc.getBalance(wallet, { commitment: "confirmed" }).send().then((r) => r.value),
    ]);
    const today = BigInt(Math.floor(Date.now() / 86_400_000));
    const drawn = claim.exists && BigInt(claim.data.day) === today ? claim.data.drawn : 0n;
    return {
      account: acct.exists ? { usdc: acct.data.usdc, perpSeq: acct.data.perpSeq } : null,
      walletUsdc: ata,
      faucetLeft: this.o.faucetDailyLimit > drawn ? this.o.faucetDailyLimit - drawn : 0n,
      lamports: BigInt(lamports),
    };
  }

  async blockhash() {
    const { value } = await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight };
  }

  async simulate(wire: string) {
    const sim = await this.rpc.simulateTransaction(wire as never, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send();
    const logs = [...(sim.value.logs ?? [])];
    if (!sim.value.err) return { error: null, logs };
    const anchor = logs.map((l) => /Error Code: (\w+)/.exec(l)?.[1]).find(Boolean);
    return { error: anchor ?? programErrorName(sim.value.err) ?? "it fails", logs: logs.slice(-8) };
  }

  async confirmation(signature: string, ms: number, unseenMs: number) {
    const start = Date.now();
    for (;;) {
      const { value } = await this.rpc.getSignatureStatuses([signature as never], { searchTransactionHistory: true }).send();
      const s = value[0];
      if (s?.err) return { error: programErrorName(s.err) ?? "failed" };
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return "ok" as const;
      if (!s && Date.now() - start > unseenMs) return "unknown" as const;
      if (Date.now() - start > ms) return "pending" as const;
      await new Promise((r) => setTimeout(r, 1_500));
    }
  }

  async position(account: Address, seriesId: bigint) {
    const p = await tredio.fetchMaybePosition(this.rpc, await pdas.position(account, seriesId), { commitment: "confirmed" });
    return p.exists ? { up: p.data.up, down: p.data.down } : null;
  }

  async perpRequest(account: Address, seq: bigint) {
    const p = await tredio.fetchMaybePerpPosition(this.rpc, await pdas.perpPosition(account, seq), { commitment: "confirmed" });
    if (!p.exists) return null;
    return { state: p.data.state === 0 ? "pending-open" : p.data.state === 1 ? "open" : "other", isLong: p.data.isLong, margin: p.data.margin };
  }

  async lookupTable() {
    if (!this.o.lookupTable) return null;
    if (!this.tableCache || Date.now() - this.tableCache.at > 600_000) this.tableCache = { at: Date.now(), table: await fetchAddressesForLookupTables([this.o.lookupTable], this.rpc) };
    return this.tableCache.table;
  }
}
