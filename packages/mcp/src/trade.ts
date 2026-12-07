/**
 * The trade tools: Up/Down on the order book (IOC within the anchored band), complete sets and
 * redemptions, perp requests, and trend coins. Each is signed by the trading account's session key
 * and is a dry run (a simulation that shows the effect, or the program's error by name) unless
 * `confirm` is true. A confirmed trade is checked against the session on chain (expiry, allowed
 * actions, its daily cap) and the user's spending policy, reserved in the ledger, sent, confirmed
 * and settled in the ledger with what it actually moved.
 */
import { type Address, getBase64Encoder, type Instruction, type KeyPairSigner } from "@solana/kit";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { anchoredBuyTick, anchoredSellTick, pdas, tredio } from "@tredio/sdk";
import { z } from "zod";
import { ACTION, bestTick, type Chain, curvePda, NO_ADDRESS, perpPositionJson, SESSION_ACTIONS, sessionBand, sessionJson, seriesJson, WINDOW_NAMES } from "./chain";
import { PolicyRefusal, policyJson, type SpendGuard, type TradeTool } from "./policy";
import { amount, run, seriesId, trendArg, windowArg } from "./tools";
import type { TxSender } from "./tx";
import { LOT, MAX_TICK, MIN_TICK, points, TICK, tickPrice, toUnits, usdc } from "./units";

export interface TradingDeps {
  /** The trading account the session key acts for. */
  account: Address;
  session: KeyPairSigner;
  sender: TxSender;
  guard: SpendGuard;
}

type Kind = "account" | "position" | "holding" | "perp";
interface Watch {
  address: Address;
  kind: Kind;
}

const b64 = getBase64Encoder();
const MAX_FILLS = 40;
const DEFAULT_SLIPPAGE_BPS = 300;

function decode(kind: Kind, data: Uint8Array | null) {
  if (!data) return null;
  switch (kind) {
    case "account": {
      const a = tredio.getTradingAccountDecoder().decode(data);
      return { usdc: a.usdc };
    }
    case "position": {
      // Up and Down sit at the same offsets in every position layout.
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      return { up: dv.getBigUint64(48, true), down: dv.getBigUint64(56, true) };
    }
    case "holding":
      return { coins: tredio.getHoldingDecoder().decode(data).coins };
    case "perp": {
      const p = tredio.getPerpPositionDecoder().decode(data);
      return { state: BigInt(p.state), margin: p.margin, qty: p.qty };
    }
  }
}

/** Before and after of each watched account, amounts as decimals, with the change. */
function effectOf(watch: Watch[], before: Map<string, Uint8Array | null>, after: Map<string, Uint8Array | null>) {
  const out: Record<string, unknown> = {};
  for (const w of watch) {
    const a = decode(w.kind, before.get(w.address) ?? null);
    const b = decode(w.kind, after.get(w.address) ?? null);
    const fields = Object.keys(b ?? a ?? {}) as Array<keyof NonNullable<typeof a>>;
    const show = (k: string, v: bigint) => (k === "state" ? Number(v) : k === "qty" ? v.toString() : usdc(v));
    out[w.kind] = {
      address: w.address,
      existsBefore: a !== null,
      ...Object.fromEntries(
        fields.map((k) => {
          const x = ((a as Record<string, bigint> | null)?.[k] ?? 0n) as bigint;
          const y = ((b as Record<string, bigint> | null)?.[k] ?? 0n) as bigint;
          return [k, { before: show(k, x), after: show(k, y), change: k === "state" ? y - x : k === "qty" ? (y - x).toString() : usdc(y - x) }];
        }),
      ),
    };
  }
  return out;
}

const raw = (out: Record<string, unknown>, kind: Kind, field: string): { before: bigint; after: bigint } | null => {
  const e = (out[kind] as Record<string, { before: string; after: string }> | undefined)?.[field];
  return e ? { before: toUnits(e.before.replace(/^-/, "")) * (e.before.startsWith("-") ? -1n : 1n), after: toUnits(e.after.replace(/^-/, "")) * (e.after.startsWith("-") ? -1n : 1n) } : null;
};

export function registerTradeTools(server: McpServer, chain: Chain, t: TradingDeps, explorer: (sig: string) => string): string[] {
  const now = () => chain.now();
  const cluster = chain.deployment.cluster;

  async function states(watch: Watch[]): Promise<Map<string, Uint8Array | null>> {
    const res = await chain.rpc.getMultipleAccounts(watch.map((w) => w.address), { encoding: "base64", commitment: "confirmed" }).send();
    const m = new Map<string, Uint8Array | null>();
    watch.forEach((w, i) => {
      const a = res.value[i];
      m.set(w.address, a ? Uint8Array.from(b64.encode(a.data[0])) : null);
    });
    return m;
  }

  async function session() {
    const a = await chain.tradingAccount(t.account);
    if (!a) throw new Error(`the trading account ${t.account} does not exist on ${cluster}`);
    return { account: a, session: a.sessions.find((s) => s.key === t.session.address) ?? null };
  }

  /** Why the session on chain would refuse this action, before the program says so. */
  function sessionRefusal(s: tredio.Session | null, action: number, spend: bigint): string | null {
    if (!s) return `the key ${t.session.address} is not a session of ${t.account}; the account's owner grants one in the app`;
    const j = sessionJson(s, now());
    if (j.expired) return `the session expired at ${new Date(Number(s.expires) * 1000).toISOString()}; the account's owner grants a new one`;
    if ((s.allowed & (1 << action)) === 0) return `the session is not allowed to ${SESSION_ACTIONS[action]} (it may: ${j.allowed.join(", ") || "nothing"}); the owner chooses a session's actions when granting it`;
    if (spend > toUnits(j.leftTodayUsdc)) return `${usdc(spend)} USDC is above what the session may still move today on chain: ${j.leftTodayUsdc} of its ${j.dailyCapUsdc} USDC daily cap is left (UTC day)`;
    return null;
  }

  interface Plan {
    tool: TradeTool;
    args: Record<string, unknown>;
    action: number;
    /** USDC the trade may move out at most (the policy and the session cap check this). */
    spend: bigint;
    ixs: Instruction[];
    watch: Watch[];
    quote: Record<string, unknown>;
    confirm: boolean;
    note?: string;
  }

  async function execute(p: Plan): Promise<Record<string, unknown>> {
    const { session: s } = await session();
    const base = {
      tool: p.tool,
      account: t.account,
      sessionKey: t.session.address,
      feePayer: t.sender.sponsored ? { sponsor: t.sender.payer.address } : { sessionKey: t.session.address },
      maxSpendUsdc: usdc(p.spend),
      ...p.quote,
      ...(p.note ? { note: p.note } : {}),
    };
    const refusal = sessionRefusal(s, p.action, p.spend);
    const policy = t.guard.check(p.tool, p.spend);
    if (refusal) return { ...base, sent: false, refused: `the session on chain would refuse this: ${refusal}`, policy };
    const before = await states(p.watch);
    const sim = await t.sender.simulate(p.ixs, p.watch.map((w) => w.address));
    const effect = sim.ok ? effectOf(p.watch, before, sim.accounts) : null;
    if (!p.confirm) {
      return {
        ...base,
        dryRun: true,
        wouldSucceed: sim.ok,
        error: sim.error,
        effect,
        computeUnits: sim.unitsConsumed,
        policy,
        next: sim.ok ? (policy.allowed ? "call again with confirm: true to send it" : `the policy would refuse it: ${policy.reason}`) : "the program would refuse it; nothing was sent",
        ...(sim.ok ? {} : { logs: sim.logs.slice(-8) }),
      };
    }
    if (!sim.ok) return { ...base, sent: false, refused: `the program would refuse it (${sim.error?.name}: ${sim.error?.message}); nothing was sent`, error: sim.error, logs: sim.logs.slice(-8) };
    let entry: ReturnType<SpendGuard["reserve"]>;
    try {
      entry = t.guard.reserve({ tool: p.tool, account: t.account, signer: t.session.address, spend: p.spend, args: p.args });
    } catch (e) {
      if (e instanceof PolicyRefusal) return { ...base, sent: false, refused: e.message, policy };
      throw e;
    }
    let sent: Awaited<ReturnType<TxSender["send"]>>;
    try {
      sent = await t.sender.send(p.ixs);
    } catch (e) {
      // It may or may not have gone out: the reservation keeps counting until someone checks.
      t.guard.settle(entry.id, { status: "unknown", error: String((e as Error).message ?? e) });
      throw new Error(`sending failed and the trade may or may not have landed (ledger entry ${entry.id}): ${String((e as Error).message ?? e)}`);
    }
    if (!sent.signature) {
      t.guard.settle(entry.id, { status: "refused", error: `${sent.error?.name}: ${sent.error?.message}` });
      return { ...base, sent: false, refused: `the sponsor refused it: ${sent.error?.message}`, logs: sent.logs.slice(-8), ledgerEntry: entry.id };
    }
    if (!sent.ok) {
      const unknown = sent.error?.name === "Unconfirmed";
      t.guard.settle(entry.id, { status: unknown ? "unknown" : "failed", signature: sent.signature, error: `${sent.error?.name}: ${sent.error?.message}` });
      return { ...base, sent: true, landed: false, signature: sent.signature, explorer: explorer(sent.signature), error: sent.error, logs: sent.logs.slice(-8), ledgerEntry: entry.id };
    }
    const after = await states(p.watch);
    const actual = effectOf(p.watch, before, after);
    const usdcMove = raw(actual, "account", "usdc");
    const spent = usdcMove && usdcMove.before > usdcMove.after ? usdcMove.before - usdcMove.after : 0n;
    t.guard.settle(entry.id, { status: "sent", signature: sent.signature, spent: p.spend > 0n ? spent : 0n });
    return { ...base, sent: true, landed: true, signature: sent.signature, explorer: explorer(sent.signature), effect: actual, spentUsdc: usdc(spent), sponsorLamports: sent.sponsorLamports, ledgerEntry: entry.id };
  }

  const confirmArg = z.boolean().default(false).describe("false (the default) only simulates; true sends it, within the trading policy");
  const slippage = z.number().int().min(0).max(5_000).default(DEFAULT_SLIPPAGE_BPS).describe("basis points of slippage allowed past the best price or the current index (default 300 = 3%)");
  const seriesSelector = {
    series: seriesId.optional().describe("the series id (from get_trend or get_market); or give trend and window"),
    trend: trendArg.optional().describe("trend identifier or #number, with window"),
    window: windowArg.optional().describe("the series window; default the shortest window with a series open for trading"),
  };

  async function resolveSeries(a: { series?: bigint; trend?: string; window?: string }): Promise<tredio.Series> {
    if (a.series !== undefined) {
      const s = await chain.series(a.series);
      if (!s) throw new Error(`no series ${a.series}`);
      return s;
    }
    if (!a.trend) throw new Error("give a series id, or a trend (and optionally a window)");
    const tr = await chain.trend(a.trend);
    const windows = a.window ? [WINDOW_NAMES[a.window]!] : await chain.windows();
    let last: tredio.Series | null = null;
    for (const w of windows) {
      const s = await chain.latestSeries(tr.number, w);
      if (s && s.outcome === 0 && now() < Number(s.expiry)) return s;
      last ??= s;
    }
    if (a.window && last) return last;
    throw new Error(`${tr.identifier} has no series open for trading${a.window ? ` in the ${a.window} window` : ""}; the keeper opens new ones while the index is fresh`);
  }

  const seriesAddr = (s: tredio.Series) => pdas.series(s.id);
  const position = (s: tredio.Series) => pdas.position(t.account, s.id);

  async function placeOrder(dir: 0 | 1, a: { series?: bigint; trend?: string; window?: string; side: "up" | "down"; amount: string; limitPrice?: string; maxSlippageBps: number; confirm: boolean }) {
    const tool: TradeTool = dir === 0 ? "buy_outcome" : "sell_outcome";
    const s = await resolveSeries(a);
    if (s.market === NO_ADDRESS) throw new Error(`series ${s.id} has no order book yet`);
    const [reg, m, cfg] = await Promise.all([chain.registry(), chain.market(s.market), chain.config()]);
    if (!m) throw new Error(`the order book ${s.market} of series ${s.id} is gone`);
    const band = sessionBand(reg, s, now(), chain.fair);
    if (!band.tradable) throw new Error(`a session key cannot trade series ${s.id} now: ${band.reason}`);
    const size = toUnits(a.amount);
    if (size === 0n || size % LOT !== 0n) throw new Error("amount is in tokens, above 0, in steps of 0.001");
    const fair = a.side === "up" ? band.fairUp! : band.fairDown!;
    const best = bestTick(m, a.side, dir === 0 ? "asks" : "bids");
    if (best === null) throw new Error(`nobody is ${dir === 0 ? "selling" : "buying"} ${a.side} on series ${s.id}'s book now (get_market shows the depth)`);
    const bps = BigInt(a.maxSlippageBps);
    const own = a.limitPrice === undefined ? null : Number(toUnits(a.limitPrice) / TICK);
    let limit: number;
    if (dir === 0) {
      const slip = Number((BigInt(best) * (10_000n + bps)) / 10_000n);
      limit = Math.min(anchoredBuyTick(fair), slip, own ?? MAX_TICK, MAX_TICK);
      if (limit < best) throw new Error(`the best ${a.side} ask is ${tickPrice(best)} USDC, above this order's limit of ${tickPrice(limit)} (the session band allows up to ${tickPrice(anchoredBuyTick(fair))}, fair value ${usdc(fair)})`);
    } else {
      const slip = Number((BigInt(best) * (10_000n - bps) + 9_999n) / 10_000n);
      limit = Math.max(anchoredSellTick(fair), slip, own ?? MIN_TICK, MIN_TICK);
      if (limit > best) throw new Error(`the best ${a.side} bid is ${tickPrice(best)} USDC, below this order's limit of ${tickPrice(limit)} (the session band allows down to ${tickPrice(anchoredSellTick(fair))}, fair value ${usdc(fair)})`);
    }
    const pos = await position(s);
    if (dir === 1) {
      const held = await chain.positionBalances(pos);
      const have = held ? (a.side === "up" ? held.up : held.down) : 0n;
      if (have < size) throw new Error(`the account holds ${usdc(have)} ${a.side} of series ${s.id}, less than ${a.amount}`);
    }
    const cost = (size / LOT) * BigInt(limit);
    const spend = dir === 0 ? cost + (cost * BigInt(cfg.takerFeeBps) + 9_999n) / 10_000n : 0n;
    const ix = await tredio.getPlaceInstructionAsync({
      registry: chain.registryAddress,
      series: await seriesAddr(s),
      market: s.market,
      account: t.account,
      position: pos,
      signer: t.session,
      payer: t.sender.payer,
      side: a.side === "up" ? 0 : 1,
      dir,
      tick: limit,
      size,
      tif: 2,
      maxFills: MAX_FILLS,
    });
    return execute({
      tool,
      args: { series: s.id.toString(), side: a.side, amount: a.amount, limitPrice: tickPrice(limit) },
      action: ACTION.PLACE_ORDER,
      spend,
      ixs: [ix],
      watch: [
        { address: t.account, kind: "account" },
        { address: pos, kind: "position" },
      ],
      quote: { series: seriesJson(s, now()), side: a.side, amount: a.amount, limitPrice: tickPrice(limit), bestPrice: tickPrice(best), fairPrice: usdc(fair), takerFeeBps: cfg.takerFeeBps, orderType: "immediate-or-cancel: what does not fill at or better than the limit is dropped" },
      confirm: a.confirm,
    });
  }

  const tools: string[] = [];
  const reg = (name: TradeTool | "get_trading_policy", def: { title: string; description: string; inputSchema: Record<string, z.ZodType>; annotations: Record<string, boolean> }, fn: (a: never) => Promise<Record<string, unknown>>) => {
    server.registerTool(name, def as never, run(fn) as never);
    tools.push(name);
  };
  const SENDS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

  reg(
    "get_trading_policy",
    {
      title: "Trading policy",
      description: "What the trade tools may do: the trading account and session key, the session's limits on chain (expiry, allowed actions, daily USDC cap and today's spend), the user's spending policy (allowed tools, caps per call and per UTC day), today's ledger of trades sent from this server, and the fee payer.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      const { account: a, session: s } = await session();
      return {
        cluster,
        account: t.account,
        accountUsdc: usdc(a.usdc),
        sessionKey: t.session.address,
        sessionOnChain: s ? sessionJson(s, now()) : null,
        sessionProblem: s ? null : "this key is not a session of the account; every trade would be refused",
        feePayer: t.sender.sponsored ? { sponsor: t.sender.payer.address, note: "the sponsor pays fees and rent" } : { sessionKey: t.session.address, note: "the session key pays fees and rent in SOL" },
        policy: policyJson(t.guard.policy),
        ledgerFile: t.guard.ledger.file,
        today: t.guard.summary(),
      };
    },
  );

  reg(
    "buy_outcome",
    {
      title: "Buy Up or Down",
      description:
        "Buys Up or Down tokens of a series on Tredio's order book, immediate-or-cancel. The limit is the best ask plus maxSlippageBps, never above the session's anchored band (fair value + 0.10 USDC) or limitPrice; what does not fill is dropped. Each token pays 1 USDC if its side wins. A dry run unless confirm is true.",
      inputSchema: { ...seriesSelector, side: z.enum(["up", "down"]), amount: amount.describe("tokens to buy, in steps of 0.001"), limitPrice: amount.optional().describe("highest price per token in USDC"), maxSlippageBps: slippage, confirm: confirmArg },
      annotations: SENDS,
    },
    (a: Parameters<typeof placeOrder>[1]) => placeOrder(0, a),
  );

  reg(
    "sell_outcome",
    {
      title: "Sell Up or Down",
      description: "Sells held Up or Down tokens of a series on the order book, immediate-or-cancel, at the best bid minus maxSlippageBps at worst, never below the session's anchored band (fair value - 0.10 USDC) or limitPrice. A dry run unless confirm is true.",
      inputSchema: { ...seriesSelector, side: z.enum(["up", "down"]), amount: amount.describe("tokens to sell, in steps of 0.001"), limitPrice: amount.optional().describe("lowest price per token in USDC"), maxSlippageBps: slippage, confirm: confirmArg },
      annotations: SENDS,
    },
    (a: Parameters<typeof placeOrder>[1]) => placeOrder(1, a),
  );

  reg(
    "mint_sets",
    {
      title: "Mint complete sets",
      description: "Mints complete sets of a series: each costs exactly 1 USDC and gives 1 Up and 1 Down (redeem gives the USDC back at any time). Needs a series open for trading and a fresh index. A dry run unless confirm is true.",
      inputSchema: { ...seriesSelector, amount: amount.describe("USDC to put in, which is also the number of sets"), confirm: confirmArg },
      annotations: SENDS,
    },
    async (a: { series?: bigint; trend?: string; window?: string; amount: string; confirm: boolean }) => {
      const s = await resolveSeries(a);
      const amt = toUnits(a.amount);
      if (amt === 0n) throw new Error("amount must be above 0");
      const pos = await position(s);
      const ix = await tredio.getMintSetsInstructionAsync({ registry: chain.registryAddress, series: await seriesAddr(s), account: t.account, position: pos, signer: t.session, payer: t.sender.payer, amount: amt });
      return execute({
        tool: "mint_sets",
        args: { series: s.id.toString(), amount: a.amount },
        action: ACTION.MINT_SETS,
        spend: amt,
        ixs: [ix],
        watch: [
          { address: t.account, kind: "account" },
          { address: pos, kind: "position" },
        ],
        quote: { series: seriesJson(s, now()), sets: a.amount },
        confirm: a.confirm,
      });
    },
  );

  reg(
    "redeem",
    {
      title: "Redeem",
      description: "Turns outcome tokens back into USDC: while a series is open, redeems complete sets (1 Up + 1 Down = 1 USDC; amount defaults to every complete set held); once it is settled, redeems every token held for the payout (winners 1 USDC each, 0.5 each when void). A dry run unless confirm is true.",
      inputSchema: { ...seriesSelector, amount: amount.optional().describe("sets to redeem while the series is open"), confirm: confirmArg },
      annotations: SENDS,
    },
    async (a: { series?: bigint; trend?: string; window?: string; amount?: string; confirm: boolean }) => {
      const s = await resolveSeries(a);
      const pos = await position(s);
      const held = await chain.positionBalances(pos);
      if (!held || (held.up === 0n && held.down === 0n)) throw new Error(`the account holds nothing in series ${s.id}`);
      const { up, down } = held;
      let ix: Instruction;
      let quote: Record<string, unknown>;
      if (s.outcome === 0) {
        const sets = a.amount === undefined ? (up < down ? up : down) : toUnits(a.amount);
        if (sets === 0n) throw new Error(`series ${s.id} is not settled yet and the account holds no complete set (Up ${usdc(up)}, Down ${usdc(down)}); sell_outcome sells one side`);
        ix = tredio.getRedeemSetsInstruction({ series: await seriesAddr(s), account: t.account, position: pos, signer: t.session, amount: sets });
        quote = { kind: "complete sets", sets: usdc(sets) };
      } else {
        ix = tredio.getRedeemWinningsInstruction({ series: await seriesAddr(s), account: t.account, position: pos, signer: t.session, up, down });
        quote = { kind: "winnings", outcome: seriesJson(s, now()).outcome, up: usdc(up), down: usdc(down) };
      }
      return execute({
        tool: "redeem",
        args: { series: s.id.toString(), ...quote },
        action: ACTION.REDEEM,
        spend: 0n,
        ixs: [ix],
        watch: [
          { address: t.account, kind: "account" },
          { address: pos, kind: "position" },
        ],
        quote: { series: seriesJson(s, now()), ...quote },
        confirm: a.confirm,
      });
    },
  );

  const fillNote =
    "Perp orders fill at the next oracle report: the keeper executes the request at the first index a newer report sets. An open that no report answers within about 3 minutes, or whose fill index is past acceptableIndex, is refunded; a close has no time limit and waits for its report (past acceptableIndex the position stays open). get_account shows the position's state.";

  reg(
    "open_perp",
    {
      title: "Open a perp",
      description: "Requests an attention perp: long or short a trend's index with isolated margin, 1x to 3x, 10% maintenance, skew funding, the pool as counterparty. One contract is worth 1 USDC per index point. The fill happens at the next oracle report (not now); acceptableIndex bounds it (current index plus or minus maxSlippageBps). A dry run unless confirm is true.",
      inputSchema: {
        trend: trendArg,
        side: z.enum(["long", "short"]),
        marginUsdc: amount.describe("USDC margin (at least 1)"),
        leverage: z.number().min(1).max(3).default(1).describe("1 to 3"),
        maxSlippageBps: slippage,
        confirm: confirmArg,
      },
      annotations: SENDS,
    },
    async (a: { trend: string; side: "long" | "short"; marginUsdc: string; leverage: number; maxSlippageBps: number; confirm: boolean }) => {
      const [tr, r, { account: acct }] = await Promise.all([chain.trend(a.trend), chain.registry(), session()]);
      const slot = tr.slotData;
      if (tr.status !== "active") throw new Error(`${tr.identifier} is ${tr.status}; new perps need an active trend`);
      if (now() - Number(slot.updatedAt) > Number(r.params.stalenessLimit)) throw new Error(`${tr.identifier}'s index is stale (${now() - Number(slot.updatedAt)} s old); new perps wait for the next report`);
      const margin = toUnits(a.marginUsdc);
      const bps = BigInt(a.maxSlippageBps);
      const acceptable = a.side === "long" ? (slot.index * (10_000n + bps)) / 10_000n : (slot.index * (10_000n - bps)) / 10_000n;
      const pos = await pdas.perpPosition(t.account, acct.perpSeq);
      const ix = await tredio.getRequestOpenInstructionAsync({
        registry: chain.registryAddress,
        account: t.account,
        position: pos,
        signer: t.session,
        payer: t.sender.payer,
        trendNumber: tr.number,
        slot: tr.slot,
        isLong: a.side === "long",
        margin,
        leverageBps: Math.round(a.leverage * 10_000),
        acceptableIndex: acceptable,
      });
      return execute({
        tool: "open_perp",
        args: { trend: tr.identifier, side: a.side, marginUsdc: a.marginUsdc, leverage: a.leverage, acceptableIndex: points(acceptable) },
        action: ACTION.PERP_ORDER,
        spend: margin,
        ixs: [ix],
        watch: [
          { address: t.account, kind: "account" },
          { address: pos, kind: "perp" },
        ],
        quote: { trend: tr.identifier, side: a.side, index: points(slot.index), acceptableIndex: points(acceptable), leverage: a.leverage, position: pos, seq: acct.perpSeq.toString() },
        note: fillNote,
        confirm: a.confirm,
      });
    },
  );

  async function perpOf(ref: { position?: string; seq?: string }) {
    if (ref.position) {
      const p = await tredio.fetchMaybePerpPosition(chain.rpc, ref.position as Address);
      if (!p.exists || p.data.account !== t.account) throw new Error(`${ref.position} is not a perp position of ${t.account}`);
      return { address: ref.position as Address, data: p.data };
    }
    if (ref.seq === undefined) throw new Error("give the position (its address) or its seq, as get_account lists them");
    const address = await pdas.perpPosition(t.account, BigInt(ref.seq));
    const p = await tredio.fetchMaybePerpPosition(chain.rpc, address);
    if (!p.exists) throw new Error(`the account has no perp position ${ref.seq}`);
    return { address, data: p.data };
  }
  const perpRef = { position: z.string().trim().optional().describe("the position's address"), seq: z.string().regex(/^\d+$/).optional().describe("or its sequence number on the account") };

  reg(
    "close_perp",
    {
      title: "Close a perp",
      description: "Requests the close of an open perp position; it fills at the next oracle report, at an index no worse than the current one plus or minus maxSlippageBps. A dry run unless confirm is true.",
      inputSchema: { ...perpRef, maxSlippageBps: slippage, confirm: confirmArg },
      annotations: SENDS,
    },
    async (a: { position?: string; seq?: string; maxSlippageBps: number; confirm: boolean }) => {
      const p = await perpOf(a);
      if (p.data.state !== 1) throw new Error(`position ${p.data.seq} is ${perpPositionJson(p.address, p.data).state}, not open`);
      const r = await chain.registry();
      const slot = r.slots[p.data.slot]!;
      const bps = BigInt(a.maxSlippageBps);
      const acceptable = p.data.isLong ? (slot.index * (10_000n - bps)) / 10_000n : (slot.index * (10_000n + bps)) / 10_000n;
      const ix = await tredio.getRequestCloseInstructionAsync({ registry: chain.registryAddress, account: t.account, position: p.address, signer: t.session, acceptableIndex: acceptable });
      return execute({
        tool: "close_perp",
        args: { position: p.address, acceptableIndex: points(acceptable) },
        action: ACTION.PERP_ORDER,
        spend: 0n,
        ixs: [ix],
        watch: [
          { address: t.account, kind: "account" },
          { address: p.address, kind: "perp" },
        ],
        quote: { position: perpPositionJson(p.address, p.data), index: points(slot.index), acceptableIndex: points(acceptable) },
        note: fillNote,
        confirm: a.confirm,
      });
    },
  );

  reg(
    "add_perp_margin",
    {
      title: "Add perp margin",
      description: "Adds USDC margin to an open perp position, lowering its liquidation index. A dry run unless confirm is true.",
      inputSchema: { ...perpRef, amountUsdc: amount, confirm: confirmArg },
      annotations: SENDS,
    },
    async (a: { position?: string; seq?: string; amountUsdc: string; confirm: boolean }) => {
      const p = await perpOf(a);
      const amt = toUnits(a.amountUsdc);
      const ix = await tredio.getAddMarginInstructionAsync({ account: t.account, position: p.address, signer: t.session, amount: amt });
      return execute({
        tool: "add_perp_margin",
        args: { position: p.address, amountUsdc: a.amountUsdc },
        action: ACTION.PERP_ORDER,
        spend: amt,
        ixs: [ix],
        watch: [
          { address: t.account, kind: "account" },
          { address: p.address, kind: "perp" },
        ],
        quote: { position: perpPositionJson(p.address, p.data) },
        confirm: a.confirm,
      });
    },
  );

  async function coinTrade(buy: boolean, a: { trend: string; amount: string; maxSlippageBps: number; confirm: boolean }) {
    const tr = await chain.trend(a.trend);
    const curve = await curvePda(tr.number);
    const c = await tredio.fetchMaybeCurve(chain.rpc, curve);
    if (!c.exists) throw new Error(`${tr.identifier} has no coin yet`);
    const trendAddr = await pdas.trend(tr.number);
    const trendAcc = await tredio.fetchTrend(chain.rpc, trendAddr);
    const earner = await pdas.earner(trendAcc.data.surfacer);
    const holding = await pdas.holding(t.account, tr.number);
    const amt = toUnits(a.amount);
    if (amt === 0n) throw new Error("amount must be above 0");
    const build = (minOut: bigint) =>
      (buy ? tredio.getBuyCoinInstructionAsync : tredio.getSellCoinInstructionAsync)({
        registry: chain.registryAddress,
        curve,
        trend: trendAddr,
        earner,
        account: t.account,
        holding,
        signer: t.session,
        payer: t.sender.payer,
        ...(buy ? { usdcIn: amt, minOut } : { coinsIn: amt, minOut }),
      } as never) as Promise<Instruction>;
    const watch: Watch[] = [
      { address: t.account, kind: "account" },
      { address: holding, kind: "holding" },
    ];
    // Quote by simulating with no minimum, then require that less the slippage allowed.
    const before = await states(watch);
    const probe = await t.sender.simulate([await build(0n)], watch.map((w) => w.address));
    let expected = 0n;
    if (probe.ok) {
      const e = effectOf(watch, before, probe.accounts);
      const mv = buy ? raw(e, "holding", "coins") : raw(e, "account", "usdc");
      expected = mv ? mv.after - mv.before : 0n;
    }
    const minOut = (expected * (10_000n - BigInt(a.maxSlippageBps))) / 10_000n;
    return execute({
      tool: buy ? "buy_coin" : "sell_coin",
      args: { trend: tr.identifier, amount: a.amount, minOut: usdc(minOut) },
      action: ACTION.COIN_TRADE,
      spend: buy ? amt : 0n,
      ixs: [await build(minOut)],
      watch,
      quote: { trend: tr.identifier, coin: c.data.mint, [buy ? "usdcIn" : "coinsIn"]: a.amount, [buy ? "expectedCoins" : "expectedUsdc"]: usdc(expected), [buy ? "minCoinsOut" : "minUsdcOut"]: usdc(minOut) },
      confirm: a.confirm,
    });
  }

  reg(
    "buy_coin",
    {
      title: "Buy a trend coin",
      description: "Buys a trend's coin with USDC from the account: on its bonding curve (1% fee, a floor that ratchets with the trend's peak attention, at most 20% price impact per trade) or in its pool after graduation. The quote comes from a simulation; the trade requires at least that less maxSlippageBps. Needs an active trend with a fresh index. A dry run unless confirm is true.",
      inputSchema: { trend: trendArg, amount: amount.describe("USDC to spend"), maxSlippageBps: slippage, confirm: confirmArg },
      annotations: SENDS,
    },
    (a: { trend: string; amount: string; maxSlippageBps: number; confirm: boolean }) => coinTrade(true, a),
  );

  reg(
    "sell_coin",
    {
      title: "Sell a trend coin",
      description: "Sells held coins of a trend back for USDC to the account (whatever the trend's status). The quote comes from a simulation; the trade requires at least that less maxSlippageBps. A dry run unless confirm is true.",
      inputSchema: { trend: trendArg, amount: amount.describe("coins to sell"), maxSlippageBps: slippage, confirm: confirmArg },
      annotations: SENDS,
    },
    (a: { trend: string; amount: string; maxSlippageBps: number; confirm: boolean }) => coinTrade(false, a),
  );

  return tools;
}
