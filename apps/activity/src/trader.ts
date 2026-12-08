// One persona on chain: its bot-labelled trading account, the session key it grants itself, its
// funding, what it holds, and each action it takes. The wallet pays fees and rent and signs owner
// requests and faucet draws; every trade is signed by the session key.
import { type Address, type Instruction, type KeyPairSigner, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { faucet, loadOrCreateKeypair, pdas, send, tredio } from "@tredio/sdk";
import type { Persona } from "./personas";
import type { Action, State } from "./plan";
import { ownedBy, type World } from "./world";

export const LABEL_BOT = 2;
/** Mint sets, redeem, place and cancel orders, perp orders, coin trades. */
export const SESSION_ACTIONS = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 6);
/** The persona stops at this share of its session's on-chain daily cap. */
export const LOCAL_CAP_SHARE = 0.9;

const BUY = 0;
const SELL = 1;
const IOC = 2;
const SIDE = { up: 0, down: 1 } as const;
const units = (x: number) => BigInt(Math.floor(x * 1e6));
/** Token sizes in whole lots of 0.001. */
const lots = (x: number) => (units(x) / 1000n) * 1000n;
const num = (x: bigint) => Number(x) / 1e6;

type Log = (fields: Record<string, unknown>, msg: string) => void;

export const holdingAddress = (account: Address, trendNumber: number): Promise<Address> => pdas.holding(account, trendNumber);

/** The SPL Memo program (v2). */
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address;
/** A memo (the app sends the same one when it buys early access). */
export const memoInstruction = (text: string): Instruction => ({ programAddress: MEMO_PROGRAM, accounts: [], data: new TextEncoder().encode(text) });

export interface SetupOptions {
  /** Opens and labels a trader not labelled yet; without it such a trader is left out, never traded unlabelled. */
  admin: KeyPairSigner | null;
  funder: KeyPairSigner | null;
  minSol: number;
  topUpSol: number;
  sessionDays: number;
}

export class Trader {
  account!: Address;
  wallet!: KeyPairSigner;
  session!: KeyPairSigner;
  readonly signatures: string[] = [];
  private surfacers = new Map<number, Address>();

  constructor(
    readonly persona: Persona,
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly registry: Address,
    private readonly usdcMint: Address,
    private readonly log: Log,
  ) {}

  private async send(name: string, ixs: Instruction[], computeUnits = 300_000): Promise<string> {
    const sent = await send(this.rpc, this.wallet, ixs, { computeUnits });
    this.log({ persona: this.persona.handle, step: name, signature: sent.signature }, "sent");
    return sent.signature;
  }

  /** Opens the account and labels it in one transaction (it never exists without its bot label), or labels an open one. */
  private async openOrLabel(exists: boolean, admin: KeyPairSigner): Promise<void> {
    const label = await tredio.getSetLabelInstructionAsync({ account: this.account, authority: admin, label: LABEL_BOT });
    if (!exists) await this.send("open and label", [await tredio.getOpenWalletAccountInstructionAsync({ wallet: this.wallet, payer: this.wallet, ticketExpires: 0n }), label], 120_000);
    else await this.send("label", [label], 60_000);
  }

  async setup(o: SetupOptions, now: number): Promise<void> {
    this.wallet = await loadOrCreateKeypair(this.persona.wallet);
    this.session = await loadOrCreateKeypair(this.persona.session);
    this.account = await pdas.walletAccount(this.wallet.address);

    const sol = Number((await this.rpc.getBalance(this.wallet.address).send()).value) / 1e9;
    if (sol < o.minSol) {
      if (!o.funder) throw new Error(`${this.persona.handle}: wallet ${this.wallet.address} holds ${sol} SOL and no funder is configured`);
      const sig = await send(this.rpc, o.funder, [getTransferSolInstruction({ source: o.funder, destination: this.wallet.address, amount: BigInt(Math.round(o.topUpSol * 1e9)) })], { computeUnits: 5_000 });
      this.log({ persona: this.persona.handle, sol: o.topUpSol, signature: sig.signature }, "topped up SOL");
    }

    const existing = await tredio.fetchMaybeTradingAccount(this.rpc, this.account);
    if (!existing.exists || existing.data.label !== LABEL_BOT) {
      if (!o.admin) throw new Error(`${this.persona.handle}: its account needs the admin key to be opened and labelled as a bot (ADMIN_KEYPAIR)`);
      await this.openOrLabel(existing.exists, o.admin);
    }
    const acct = await tredio.fetchTradingAccount(this.rpc, this.account);
    if (acct.data.label !== LABEL_BOT) throw new Error(`${this.persona.handle}: account is not labelled as a bot`);
    const s = acct.data.sessions.find((x) => x.key === this.session.address);
    const cap = units(this.persona.dailyCapUsdc);
    if (!s || Number(s.expires) < now + 86_400 || s.dailyCap !== cap || s.allowed !== SESSION_ACTIONS) {
      const grant = { session: this.session.address, expires: BigInt(now + Math.round(o.sessionDays * 86_400)), allowed: SESSION_ACTIONS, dailyCap: cap };
      await this.send("grant session", [await tredio.getOwnerCallInstructionAsync({ account: this.account, signer: this.wallet, action: { __kind: "GrantSession", fields: [grant] } })], 80_000);
    }
  }

  /** The account's sessions as the chain holds them now. */
  async sessions(): Promise<Array<{ key: Address; expires: number; allowed: number; dailyCap: bigint }>> {
    const acct = await tredio.fetchTradingAccount(this.rpc, this.account);
    return acct.data.sessions.map((s) => ({ key: s.key, expires: Number(s.expires), allowed: s.allowed, dailyCap: s.dailyCap }));
  }

  /** USDC in the trading account. */
  async usdc(): Promise<number> {
    return num((await tredio.fetchTradingAccount(this.rpc, this.account)).data.usdc);
  }

  /** The wallet grants `key` a session (the owner's request, as the app sends it for Autopilot). */
  async grantSession(g: { session: Address; expires: number; allowed: number; dailyCap: bigint }): Promise<string> {
    const grant = { session: g.session, expires: BigInt(g.expires), allowed: g.allowed, dailyCap: g.dailyCap };
    return this.send("grant autopilot session", [await tredio.getOwnerCallInstructionAsync({ account: this.account, signer: this.wallet, action: { __kind: "GrantSession", fields: [grant] } })], 80_000);
  }

  /**
   * Pays another trading account from this one, beside a memo, in one transaction: the owner withdraws
   * `amount` to its wallet's USDC account and deposits it into `to` (how the app buys early access to
   * paid signals).
   */
  async pay(to: Address, amount: bigint, memo: string): Promise<string> {
    const [ata] = await findAssociatedTokenPda({ owner: this.wallet.address, mint: this.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    const withdraw = await tredio.getOwnerCallInstructionAsync({ account: this.account, signer: this.wallet, destination: ata, action: { __kind: "Withdraw", amount, destination: ata } });
    const deposit = await tredio.getDepositInstructionAsync({ account: to, source: ata, depositor: this.wallet, amount });
    return this.send("pay", [withdraw, deposit, memoInstruction(memo)], 160_000);
  }

  /** Perps the persona holds or has asked to open, as `<trend number>:<long|short>`. */
  async perpsHeld(): Promise<Set<string>> {
    const perps = await ownedBy(this.rpc, tredio.PERP_POSITION_DISCRIMINATOR, tredio.getPerpPositionDecoder(), this.account);
    return new Set(perps.filter((p) => p.state === 0 || p.state === 1).map((p) => `${p.trendNumber}:${p.isLong ? "long" : "short"}`));
  }

  /** The persona's open perps, by trend number (long or short). */
  async perpSides(): Promise<Map<number, "long" | "short">> {
    const perps = await ownedBy(this.rpc, tredio.PERP_POSITION_DISCRIMINATOR, tredio.getPerpPositionDecoder(), this.account);
    return new Map(perps.filter((p) => p.state === 1).map((p) => [p.trendNumber, p.isLong ? "long" : "short"] as const));
  }

  /** What the persona holds and may still spend, against what everyone sees. */
  async state(world: World, now: number): Promise<State> {
    const [acct, positions, holdings, perps] = await Promise.all([
      tredio.fetchTradingAccount(this.rpc, this.account),
      ownedBy(this.rpc, tredio.POSITION_DISCRIMINATOR, tredio.getPositionDecoder(), this.account),
      ownedBy(this.rpc, tredio.HOLDING_DISCRIMINATOR, tredio.getHoldingDecoder(), this.account),
      ownedBy(this.rpc, tredio.PERP_POSITION_DISCRIMINATOR, tredio.getPerpPositionDecoder(), this.account),
    ]);
    const s = acct.data.sessions.find((x) => x.key === this.session.address);
    const today = BigInt(Math.floor(now / 86_400));
    const spent = s && s.day === today ? num(s.spent) : 0;
    const capLeft = Math.max(0, this.persona.dailyCapUsdc * LOCAL_CAP_SHARE - spent);
    return {
      nowSec: now,
      usdc: num(acct.data.usdc),
      capLeft,
      trends: world.trends,
      holdings: positions
        .filter((p) => p.up > 0n || p.down > 0n)
        .map((p) => {
          const sr = world.series.get(p.series)?.data;
          return { series: p.series, trading: sr !== undefined && sr.outcome === 0 && Number(sr.expiry) > now, settled: sr !== undefined && sr.outcome !== 0, up: num(p.up), down: num(p.down) };
        }),
      coins: holdings.map((h) => ({ trend: h.trendNumber, coins: num(h.coins), price: world.coinPrice.get(h.trendNumber) ?? null })),
      perps: perps.map((p) => ({ seq: p.seq, trend: p.trendNumber, state: p.state, isLong: p.isLong, openedAt: Number(p.openedAt) })),
      paused: world.paused,
    };
  }

  private async earner(trendNumber: number): Promise<Address> {
    let surfacer = this.surfacers.get(trendNumber);
    if (!surfacer) {
      surfacer = (await tredio.fetchTrend(this.rpc, await pdas.trend(trendNumber))).data.surfacer;
      this.surfacers.set(trendNumber, surfacer);
    }
    return pdas.earner(surfacer);
  }

  private async coinAccounts(trendNumber: number) {
    const [curve] = await tredio.findCurvePda({ trendNumber });
    return { registry: this.registry, curve, trend: await pdas.trend(trendNumber), earner: await this.earner(trendNumber), account: this.account, holding: await holdingAddress(this.account, trendNumber), signer: this.session, payer: this.wallet };
  }

  /** Carries out one action; returns its signature and a short description. */
  async act(a: Action, faucetDraw: number): Promise<{ signature: string; detail: string }> {
    const account = this.account;
    const session = this.session;
    const payer = this.wallet;
    const registry = this.registry;
    switch (a.kind) {
      case "faucet": {
        const amount = units(faucetDraw);
        const [ata] = await findAssociatedTokenPda({ owner: this.wallet.address, mint: this.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
        const sig = await this.send("faucet", [await faucet.getDripInstructionAsync({ wallet: this.wallet, payer, amount }), await tredio.getDepositInstructionAsync({ account, source: ata, depositor: this.wallet, amount })], 150_000);
        return { signature: sig, detail: `drew ${faucetDraw} test USDC and deposited it` };
      }
      case "redeem": {
        const position = await pdas.position(account, a.series);
        const sig = await this.send("redeem", [tredio.getRedeemWinningsInstruction({ series: await pdas.series(a.series), account, position, signer: session, up: units(a.up), down: units(a.down) })], 80_000);
        return { signature: sig, detail: `redeemed series ${a.series}` };
      }
      case "mint": {
        const sig = await this.send("mint", [await tredio.getMintSetsInstructionAsync({ registry, series: await pdas.series(a.series), account, position: await pdas.position(account, a.series), signer: session, payer, amount: units(a.amount) })], 150_000);
        return { signature: sig, detail: `minted ${a.amount} sets of series ${a.series}` };
      }
      case "buy":
      case "sell": {
        const seriesAddr = await pdas.series(a.series);
        const sr = await tredio.fetchSeries(this.rpc, seriesAddr);
        const ix = await tredio.getPlaceInstructionAsync({ registry, series: seriesAddr, market: sr.data.market, account, position: await pdas.position(account, a.series), signer: session, payer, side: SIDE[a.side], dir: a.kind === "buy" ? BUY : SELL, tick: a.tick, size: lots(a.tokens), tif: IOC, maxFills: 10 });
        const sig = await this.send(a.kind, [ix], 300_000);
        return { signature: sig, detail: `${a.kind === "buy" ? "bought" : "sold"} ${a.tokens} ${a.side.toUpperCase()} of series ${a.series} at ${(a.tick / 1000).toFixed(3)}` };
      }
      case "perpOpen": {
        const acct = await tredio.fetchTradingAccount(this.rpc, account);
        const position = await pdas.perpPosition(account, acct.data.perpSeq);
        const ix = await tredio.getRequestOpenInstructionAsync({ registry, account, position, signer: session, payer, trendNumber: a.trend.number, slot: a.trend.slot, isLong: a.isLong, margin: units(a.margin), leverageBps: a.leverageBps, acceptableIndex: units(a.acceptableIndex) });
        const sig = await this.send("perp open", [ix], 150_000);
        return { signature: sig, detail: `requested a ${a.isLong ? "long" : "short"} on trend ${a.trend.number}, ${a.margin} USDC at ${a.leverageBps / 10_000}x` };
      }
      case "perpClose": {
        const ix = await tredio.getRequestCloseInstructionAsync({ registry, account, position: await pdas.perpPosition(account, a.perp.seq), signer: session, acceptableIndex: units(a.acceptableIndex) });
        const sig = await this.send("perp close", [ix], 100_000);
        return { signature: sig, detail: `requested the close of perp ${a.perp.seq} on trend ${a.perp.trend}` };
      }
      case "coinBuy": {
        const sig = await this.send("coin buy", [await tredio.getBuyCoinInstructionAsync({ ...(await this.coinAccounts(a.trend.number)), usdcIn: units(a.usdc), minOut: 1n })], 200_000);
        return { signature: sig, detail: `bought trend ${a.trend.number}'s coin for ${a.usdc} USDC` };
      }
      case "coinSell": {
        const sig = await this.send("coin sell", [await tredio.getSellCoinInstructionAsync({ ...(await this.coinAccounts(a.trend)), coinsIn: units(a.coins), minOut: 1n })], 200_000);
        return { signature: sig, detail: `sold ${a.coins} of trend ${a.trend}'s coin` };
      }
    }
  }
}
