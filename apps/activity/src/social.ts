// One persona's social side, through the API as the app does it: its caller profile (which says it is
// a demo trader the team runs) linked to its trading account, calls and posts on live trends, replies
// to the other personas' calls, a paid signals channel for those who sell one (a signal for each perp
// it opens or closes), early access bought to other personas' channels, and Autopilot: a session
// granted on chain to Autopilot's key, rules kept running on live trends, and copies of other
// personas' perps or signals. `reconcile` brings all of that to what the persona's config asks for
// and is safe to repeat; a failure in one part is recorded and the rest goes on.
import type { Address, KeyPairSigner } from "@solana/kit";
import { channelMessage, openSignal, type Signal, signalHoldings, signalMessage } from "@tredio/autopilot";
import { failureLine, loadOrCreateKeypair, ownerRequests } from "@tredio/sdk";
import { type Api, ApiError, callMessage, linkMessage, PersonaApi, postMessage, profileMessage } from "./api";
import { agrees, callDirection, callNote, postBody, replyBody, signalNote, type TrendInfo } from "./content";
import type { Persona, Social } from "./personas";
import type { Rng } from "./plan";
import { callHorizon, callTrend, copySettings, GRANT_DAYS, nextSocialKind, RENEW_ACCESS_BEFORE_SEC, RENEW_GRANT_BEFORE_SEC, RESUME_EVERY_SEC, type RuleInput, ruleFor, type SocialKind, talkable } from "./social-plan";
import type { Trader } from "./trader";

export type SocialStep = SocialKind | "profile" | "link" | "channel" | "grant" | "access" | "follow" | "rule" | "signal";

export interface Done {
  at: number;
  persona: string;
  kind: SocialStep;
  detail: string;
  /** A transaction signature or an API id, as proof. */
  ref: string;
}

/** A call a persona made, for the others to answer. */
export interface MadeCall {
  id: number;
  persona: string;
  caller: Address;
  identifier: string;
  direction: "up" | "down";
  at: number;
}

/** What every persona's agent shares: the API, the live trends (read once a minute), each persona's keys and the calls made. */
export class SocialWorld {
  private trendsAt = 0;
  private cachedTrends: TrendInfo[] = [];
  /** By handle: each persona's trading account and caller identity. */
  readonly directory = new Map<string, { account: Address; caller: Address }>();
  readonly calls: MadeCall[] = [];
  readonly recent: Done[] = [];
  readonly errors: Array<{ at: number; persona: string; step: string; error: string }> = [];
  readonly counts: Partial<Record<SocialStep, number>> = {};

  constructor(
    readonly api: Api,
    readonly log: (fields: Record<string, unknown>, msg: string) => void,
    readonly nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  async trends(): Promise<TrendInfo[]> {
    if (this.nowSec() - this.trendsAt > 60 || this.cachedTrends.length === 0) {
      const r = await this.api.call<{ trends: TrendInfo[] }>("GET", "/trends");
      this.cachedTrends = r.trends;
      this.trendsAt = this.nowSec();
    }
    return this.cachedTrends;
  }

  done(d: Omit<Done, "at">): void {
    const row = { at: this.nowSec(), ...d };
    this.counts[d.kind] = (this.counts[d.kind] ?? 0) + 1;
    this.recent.unshift(row);
    this.recent.length = Math.min(this.recent.length, 40);
    this.log({ persona: d.persona, kind: d.kind, detail: d.detail, ref: d.ref }, "social");
  }

  fail(persona: string, step: string, e: unknown): void {
    const error = (e instanceof ApiError ? e.message : failureLine(e, 300)).replace(/(api-key=|apikey=|key=)[^&\s"']+/gi, "$1***");
    this.errors.unshift({ at: this.nowSec(), persona, step, error });
    this.errors.length = Math.min(this.errors.length, 20);
    this.log({ persona, step, err: error }, "social failed");
  }

  /** Calls the other personas made in the last day that are still open. */
  callsToAnswer(persona: string, now: number): MadeCall[] {
    while (this.calls.length && this.calls[this.calls.length - 1]!.at < now - 86_400) this.calls.pop();
    return this.calls.filter((c) => c.persona !== persona);
  }
}

interface CallerView {
  address: string;
  handle: string | null;
  bio: string | null;
  linked_account: string | null;
}
interface Follow {
  id: number;
  leader: string;
  status: "active" | "paused" | "stopped";
  statusReason?: string | null;
}
interface StoredRule {
  id: number;
  rule: RuleInput;
  ruleHash: string;
  status: "draft" | "enabled" | "paused" | "stopped";
  statusReason: string | null;
}
interface Channel {
  leader: string;
  account: string | null;
  price_usdc: string;
  period_days: number;
  reveal_delay_sec: number;
}

/** How far back a channel's signals count toward what it holds (apps/autopilot `SIGNAL_LOOKBACK_SEC`). */
const SIGNAL_LOOKBACK_SEC = 30 * 86_400;
const units = (usdc: number) => BigInt(Math.round(usdc * 1e6));
const day = (sec: number) => Math.floor(sec / 86_400);

export class SocialAgent {
  identity!: KeyPairSigner;
  papi!: PersonaApi;
  private calledToday = { day: -1, trends: new Set<string>() };
  private answered = new Set<number>();
  private resumedAt = new Map<string, number>();

  constructor(
    readonly persona: Persona & { social: Social },
    readonly trader: Trader,
    readonly world: SocialWorld,
    /** Test USDC a faucet draw takes. */
    private readonly faucetDraw = 200,
  ) {}

  get handle() {
    return this.persona.handle;
  }

  /** Loads the caller identity (made on first start) and registers the persona in the directory. */
  async load(): Promise<void> {
    this.identity ??= await loadOrCreateKeypair(this.persona.social.identity);
    this.papi ??= new PersonaApi(this.world.api, this.trader.wallet, this.trader.account, this.identity, this.world.nowSec);
    this.world.directory.set(this.handle, { account: this.trader.account, caller: this.identity.address });
  }

  private async step(name: string, run: () => Promise<void>): Promise<boolean> {
    try {
      await run();
      return true;
    } catch (e) {
      this.world.fail(this.handle, name, e);
      return false;
    }
  }

  /** Brings the persona's profile, link, channel, grant, early access, follows and rules to its config. */
  async reconcile(): Promise<void> {
    await this.load();
    const s = this.persona.social;
    const linked = (await this.step("profile", () => this.profile())) && (await this.step("link", () => this.link()));
    if (s.channel && linked) {
      if (await this.step("channel", () => this.channel(s.channel!))) await this.step("signal", () => this.syncSignals(Math.random));
    }
    const wantsAutopilot = s.rules > 0 || s.copies.length > 0 || s.buys.some((b) => b.copy);
    const granted = wantsAutopilot ? await this.step("grant", () => this.grant()) : false;
    for (const b of s.buys) await this.step("access", () => this.access(b.handle));
    if (granted) {
      await this.step("follow", () => this.follows());
      if (s.rules > 0) await this.step("rule", () => this.rules());
    }
  }

  // Profile and link.

  private async profile(): Promise<void> {
    const me = (await this.world.api.call<{ caller: CallerView | null }>("GET", `/callers/${this.identity.address}?optional=1`)).caller;
    const bio = this.persona.social.bio;
    if (me?.handle === this.handle && (me.bio ?? "") === bio) return;
    const signed = await this.papi.asCaller((issuedAt) => profileMessage({ handle: this.handle, bio, issuedAt }));
    await this.world.api.call("PUT", "/callers/me", { ...signed, handle: this.handle, bio });
    this.world.done({ persona: this.handle, kind: "profile", detail: `caller profile @${this.handle}`, ref: this.identity.address });
  }

  private async link(): Promise<void> {
    const me = (await this.world.api.call<{ caller: CallerView | null }>("GET", `/callers/${this.identity.address}?optional=1`)).caller;
    if (me?.linked_account === this.trader.account) return;
    const issuedAt = this.world.nowSec();
    const identitySignature = (await this.papi.asCaller(() => linkMessage(this.identity.address, this.trader.account, issuedAt))).signature;
    const approval = await this.papi.approve("link-identity", ownerRequests.linkIdentity(this.identity.address));
    await this.world.api.call("POST", "/callers/link", { identity: this.identity.address, account: this.trader.account, issuedAt, identitySignature, approval });
    this.world.done({ persona: this.handle, kind: "link", detail: `linked caller ${this.identity.address} to account ${this.trader.account}`, ref: this.trader.account });
  }

  // Paid signals.

  private async channels(): Promise<Channel[]> {
    return (await this.world.api.call<{ channels: Channel[] }>("GET", "/signals/channels")).channels;
  }

  private async channel(c: NonNullable<Social["channel"]>): Promise<void> {
    const mine = (await this.channels()).find((x) => x.leader === this.identity.address);
    const priceUsdc = units(c.priceUsdc).toString();
    if (mine && mine.price_usdc === priceUsdc && mine.period_days === c.periodDays && mine.reveal_delay_sec === c.revealDelaySec) return;
    const terms = { priceUsdc, periodDays: c.periodDays, revealDelaySec: c.revealDelaySec };
    const signed = await this.papi.asCaller((issuedAt) => channelMessage({ ...terms, issuedAt }));
    await this.world.api.call("PUT", "/signals/channel", { ...signed, ...terms });
    this.world.done({ persona: this.handle, kind: "channel", detail: `signals channel: ${c.priceUsdc} USDC for ${c.periodDays} days, public after ${c.revealDelaySec / 3600} h`, ref: this.identity.address });
  }

  /** Posts a signal for a perp the persona just opened or asked to close (sellers only). */
  async signal(o: { trendNumber: number; kind: "open" | "close"; side: "long" | "short"; marginUsdc?: number; leverage?: number }, rng: Rng): Promise<void> {
    if (!this.persona.social.channel) return;
    await this.step("signal", async () => {
      await this.load();
      const t = (await this.world.trends()).find((x) => x.number === o.trendNumber);
      if (!t) return;
      const note = signalNote(t, o.kind, o.side, rng);
      const fields = { kind: o.kind, market: t.identifier, side: o.side, marginUsdc: o.kind === "open" ? o.marginUsdc! : null, leverage: o.kind === "open" ? o.leverage! : null, note };
      const signed = await this.papi.asCaller((issuedAt) => signalMessage(this.identity.address, { ...fields, issuedAt }));
      const signal = { kind: o.kind, market: t.identifier, side: o.side, note, ...(o.kind === "open" ? { marginUsdc: o.marginUsdc, leverage: o.leverage } : {}) };
      const r = await this.world.api.call<{ signal: { id: number; commitTx: string } }>("POST", "/signals", { caller: signed.caller, signal, issuedAt: signed.issuedAt, signature: signed.signature });
      this.world.done({ persona: this.handle, kind: "signal", detail: `signal ${r.signal.id}: ${o.kind} ${o.side} ${t.identifier}`, ref: r.signal.commitTx });
    });
  }

  /**
   * Closes, by signal, what the channel's signals still hold but the seller no longer does: an open
   * signal goes out with the request, and a perp that was refunded, liquidated or closed without its
   * own signal would otherwise keep its followers' copies open.
   */
  private async syncSignals(rng: Rng): Promise<void> {
    const me = this.identity.address;
    const now = this.world.nowSec();
    const keys = new Map((await this.papi.authed<{ keys: Array<{ epoch: number; key: string }> }>("GET", `/signals/${me}/keys`)).keys.map((k) => [k.epoch, k.key]));
    const feed = (await this.world.api.call<{ signals: Array<{ epoch: number; iv: string; ciphertext: string; commitment: string; issuedAt: number }> }>("GET", `/signals?leader=${me}&limit=200`)).signals;
    const signals: Signal[] = [];
    for (const f of feed.filter((x) => x.issuedAt > now - SIGNAL_LOOKBACK_SEC)) {
      const key = keys.get(f.epoch);
      const opened = key ? await openSignal(key, f, f.commitment).catch(() => null) : null;
      if (opened) signals.push(opened);
    }
    const held = signalHoldings(signals);
    if (held.size === 0) return;
    const trends = new Map((await this.world.trends()).map((t) => [t.identifier, t]));
    const onChain = await this.trader.perpsHeld();
    for (const [market, h] of held) {
      const t = trends.get(market);
      // A trend that left the board takes no signal; its copies settle with it.
      if (!t || onChain.has(`${t.number}:${h.side}`)) continue;
      await this.signal({ trendNumber: t.number, kind: "close", side: h.side }, rng);
    }
  }

  /** Buys (or renews) early access to another persona's channel a day before it ends. */
  private async access(handle: string): Promise<void> {
    const leader = this.world.directory.get(handle);
    if (!leader) throw new Error(`${handle} is not set up yet`);
    const now = this.world.nowSec();
    const held = await this.papi.authed<{ expiresAt: number | null; active: boolean }>("GET", `/signals/${leader.caller}/access`);
    if (held.active && (held.expiresAt ?? 0) > now + RENEW_ACCESS_BEFORE_SEC) return;
    const ch = (await this.channels()).find((c) => c.leader === leader.caller);
    if (!ch?.account) throw new Error(`${handle} has no channel yet`);
    const price = BigInt(ch.price_usdc);
    // Short of the price, it draws test USDC from the faucet first, as it does before a trade.
    if (units(await this.trader.usdc()) < price) await this.trader.act({ kind: "faucet" }, this.faucetDraw);
    if (units(await this.trader.usdc()) < price) throw new Error(`not enough USDC for ${handle}'s signals (${Number(price) / 1e6})`);
    const tx = await this.trader.pay(ch.account as Address, price, `tredio-signals:${leader.caller}:${this.trader.account}`);
    // The API reads the payment back; it may take a moment to be readable.
    for (let i = 0; ; i++) {
      const r = await this.papi.api.raw<{ expiresAt?: number; error?: string }>("POST", `/signals/${leader.caller}/access`, { tx }, await this.papi.signedIn());
      if (r.status === 201) {
        this.world.done({ persona: this.handle, kind: "access", detail: `early access to @${handle}'s signals until ${new Date(r.body.expiresAt! * 1000).toISOString().slice(0, 10)}`, ref: tx });
        return;
      }
      if (r.status !== 409 || i >= 9) throw new ApiError(r.status, `/signals/${leader.caller}/access`, r.body);
      await Bun.sleep(3000);
    }
  }

  // Autopilot.

  /** Autopilot's session on the account: granted on chain with Autopilot's terms and confirmed to the API, renewed before it ends. */
  private async grant(): Promise<void> {
    const terms = await this.world.api.call<{ sessionKey: Address; allowed: number }>("GET", "/autopilot/grant/terms");
    const now = this.world.nowSec();
    const cap = units(this.persona.social.autopilotDailyCapUsdc);
    const onChain = (await this.trader.sessions()).find((s) => s.key === terms.sessionKey);
    const fresh = onChain && onChain.expires > now + RENEW_GRANT_BEFORE_SEC && onChain.allowed === terms.allowed && onChain.dailyCap === cap;
    const g = (await this.papi.authed<{ grant: { status: string; validUntil: number } | null }>("GET", "/autopilot/grant")).grant;
    if (fresh && g?.status === "active" && g.validUntil === onChain.expires) return;
    let ref = "confirmed";
    if (!fresh) {
      const asked = await this.papi.authed<{ session: { session: Address; expires: number; allowed: number; dailyCap: string } }>("POST", "/autopilot/grant", { dailyCap: cap.toString(), validDays: GRANT_DAYS });
      ref = await this.trader.grantSession({ session: asked.session.session, expires: asked.session.expires, allowed: asked.session.allowed, dailyCap: BigInt(asked.session.dailyCap) });
    }
    await this.papi.authed("POST", "/autopilot/grant/confirm", {});
    this.world.done({ persona: this.handle, kind: "grant", detail: `Autopilot session for ${terms.sessionKey}, ${this.persona.social.autopilotDailyCapUsdc} USDC a day for ${GRANT_DAYS} days`, ref });
  }

  /** Copies of other personas' perps and of the channels it bought with `copy`; paused ones resume at most twice a day. */
  private async follows(): Promise<void> {
    const s = this.persona.social;
    const want = [
      ...s.copies.map((c) => ({ handle: c.handle, leader: this.world.directory.get(c.handle)?.account, margin: c.marginUsdc })),
      ...s.buys.filter((b) => b.copy).map((b) => ({ handle: b.handle, leader: this.world.directory.get(b.handle) ? `signals:${this.world.directory.get(b.handle)!.caller}` : undefined, margin: b.marginUsdc })),
    ];
    const have = (await this.papi.authed<{ follows: Follow[] }>("GET", "/follows")).follows;
    const now = this.world.nowSec();
    for (const w of want) {
      if (!w.leader) continue;
      const f = have.find((x) => x.leader === w.leader);
      if (f?.status === "active") continue;
      if (f?.status === "paused") {
        if (now - (this.resumedAt.get(w.leader) ?? 0) < RESUME_EVERY_SEC) continue;
        this.resumedAt.set(w.leader, now);
        const approval = await this.papi.approve("follow", ownerRequests.resumeFollow(f.id));
        await this.papi.authed("POST", `/follows/${f.id}/status`, { status: "active", approval });
        this.world.done({ persona: this.handle, kind: "follow", detail: `resumed copying @${w.handle}${w.leader.startsWith("signals:") ? "'s signals" : ""} (${f.statusReason ?? "paused"})`, ref: String(f.id) });
        continue;
      }
      const settings = copySettings(w.margin);
      const approval = await this.papi.approve("follow", ownerRequests.follow(w.leader, settings));
      const r = await this.papi.authed<{ follow: { id: number } }>("POST", "/follows", { leader: w.leader, settings, approval });
      this.world.done({ persona: this.handle, kind: "follow", detail: `copies @${w.handle}${w.leader.startsWith("signals:") ? "'s signals" : "'s perps"} at ${w.margin} USDC a trade`, ref: String(r.follow.id) });
    }
  }

  /**
   * Keeps `rules` rules running on live trends: a rule whose trend left the board stops; one Autopilot
   * paused is backtested again and enabled at most twice a day; a missing one is written for a live
   * trend no rule of the persona trades, backtested, and enabled with the owner's approval.
   */
  private async rules(): Promise<void> {
    const markets = new Set((await this.world.api.call<{ markets: Array<{ identifier: string }> }>("GET", "/autopilot/markets")).markets.map((m) => m.identifier));
    const rules = (await this.papi.authed<{ rules: StoredRule[] }>("GET", "/autopilot/rules")).rules;
    const now = this.world.nowSec();
    // Every rule on a live trend counts toward the target, enabled or not: one Autopilot paused is
    // enabled again later instead of being replaced, and rules beyond the target are stopped.
    let running = 0;
    for (const r of rules) {
      const why = !markets.has(r.rule.trend) ? `${r.rule.trend} left the board` : running >= this.persona.social.rules ? "more rules than the persona keeps" : null;
      if (why) {
        await this.papi.authed("POST", `/autopilot/rules/${r.id}/status`, { status: "stopped" });
        this.world.done({ persona: this.handle, kind: "rule", detail: `stopped rule ${r.id}: ${why}`, ref: String(r.id) });
        continue;
      }
      running++;
      if (r.status !== "enabled" && now - (this.resumedAt.get(`rule:${r.id}`) ?? 0) >= RESUME_EVERY_SEC) {
        this.resumedAt.set(`rule:${r.id}`, now);
        await this.backtest(r.rule);
        await this.enable(r.id, r.ruleHash, `enabled rule ${r.id} again (${r.statusReason ?? r.status})`);
      }
    }
    const used = new Set(rules.map((r) => r.rule.trend));
    const rng = Math.random;
    for (let tries = 0; running < this.persona.social.rules && tries < 3; tries++) {
      const t = callTrend(talkable(await this.world.trends()).filter((x) => markets.has(x.identifier) && !used.has(x.identifier)), new Set(), rng);
      if (!t) return;
      used.add(t.identifier);
      // Triggers seldom fire on attention: try up to three, keep the first that traded in its backtest, else the last one tried.
      let chosen: { rule: RuleInput; trades: number } | null = null;
      for (let i = 0; i < 3 && !(chosen && chosen.trades > 0); i++) {
        const rule = ruleFor(t, this.persona.style, rng);
        chosen = { rule, trades: await this.backtest(rule) };
      }
      if (!chosen) continue;
      const created = (await this.papi.authed<{ rule: { id: number; ruleHash: string } }>("POST", "/autopilot/rules", { rule: chosen.rule })).rule;
      await this.enable(created.id, created.ruleHash, `rule ${created.id} "${chosen.rule.name}" (${chosen.trades} trade${chosen.trades === 1 ? "" : "s"} in its backtest)`);
      running++;
    }
  }

  /** Backtests a rule over the last week; the number of trades it would have made. */
  private async backtest(rule: RuleInput): Promise<number> {
    const r = await this.papi.authed<{ result: { stats: { trades: number } } }>("POST", "/autopilot/backtests", { rule, days: 7 });
    return r.result.stats.trades;
  }

  private async enable(id: number, ruleHash: string, detail: string): Promise<void> {
    const approval = await this.papi.approve("enable-rule", ownerRequests.enableRule(id, ruleHash));
    await this.papi.authed("POST", `/autopilot/rules/${id}/status`, { status: "enabled", ruleHash, approval });
    this.world.done({ persona: this.handle, kind: "rule", detail, ref: String(id) });
  }

  // Calls, posts and replies.

  /** One social turn: a call, a reply to another persona's call, or a post. */
  async turn(rng: Rng): Promise<SocialKind | null> {
    await this.load();
    const now = this.world.nowSec();
    if (this.calledToday.day !== day(now)) this.calledToday = { day: day(now), trends: new Set() };
    const trends = talkable(await this.world.trends());
    if (trends.length === 0) return null;
    const answerable = this.world.callsToAnswer(this.handle, now).filter((c) => !this.answered.has(c.id) && trends.some((t) => t.identifier === c.identifier));
    const s = this.persona.social;
    const kind = nextSocialKind({ callsPerDay: s.callsPerDay, postsPerDay: s.postsPerDay, callsToday: this.calledToday.trends.size, canCall: callTrend(trends, this.calledToday.trends, rng) !== null, canReply: answerable.length > 0 }, rng);
    if (kind === "call") await this.call(trends, rng);
    else if (kind === "reply") await this.reply(answerable[Math.floor(rng() * answerable.length)]!, trends, rng);
    else if (kind === "post") await this.post(trends, rng);
    return kind;
  }

  private async call(trends: TrendInfo[], rng: Rng): Promise<void> {
    const t = callTrend(trends, this.calledToday.trends, rng)!;
    const direction = callDirection(this.persona.style, t.change24h, rng);
    const horizonSec = callHorizon(rng);
    const note = callNote(t, direction, horizonSec, rng);
    const signed = await this.papi.asCaller((issuedAt) => callMessage({ identifier: t.identifier, direction, horizonSec, note, issuedAt }));
    const r = await this.world.api.call<{ call: { id: number; openingIndex: number } }>("POST", "/calls", { ...signed, identifier: t.identifier, direction, horizonSec, note });
    this.calledToday.trends.add(t.identifier);
    this.world.calls.unshift({ id: r.call.id, persona: this.handle, caller: this.identity.address, identifier: t.identifier, direction, at: this.world.nowSec() });
    this.world.done({ persona: this.handle, kind: "call", detail: `called ${t.identifier} ${direction} over ${horizonSec / 3600} h from ${r.call.openingIndex}: "${note}"`, ref: `call ${r.call.id}` });
  }

  private async post(trends: TrendInfo[], rng: Rng): Promise<void> {
    const t = trends[Math.floor(rng() * trends.length)]!;
    const holding = (await this.trader.perpSides().catch(() => new Map<number, "long" | "short">())).get(t.number);
    const body = postBody(t, rng, holding);
    await this.sendPost(t.identifier, body, null, "post");
  }

  private async reply(c: MadeCall, trends: TrendInfo[], rng: Rng): Promise<void> {
    this.answered.add(c.id);
    const t = trends.find((x) => x.identifier === c.identifier)!;
    const agree = agrees(this.persona.style, c.direction, t.change24h, rng);
    await this.sendPost(t.identifier, replyBody(t, c.persona, agree, rng), c.id, "reply");
  }

  private async sendPost(identifier: string, body: string, callId: number | null, kind: "post" | "reply"): Promise<void> {
    const signed = await this.papi.asCaller((issuedAt) => postMessage({ identifier, body, replyTo: null, callId, issuedAt }));
    const r = await this.world.api.call<{ post: { id: number } }>("POST", "/posts", { ...signed, identifier, body, replyTo: null, callId });
    this.world.done({ persona: this.handle, kind, detail: `${kind === "reply" ? `answered call ${callId} on` : "posted on"} ${identifier}: "${body}"`, ref: `post ${r.post.id}` });
  }
}
