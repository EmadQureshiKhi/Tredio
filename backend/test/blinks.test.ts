import { describe, expect, test } from "bun:test";
import { address, getCompiledTransactionMessageDecoder, getTransactionDecoder, type V0CompiledTransactionMessage } from "@solana/kit";
import { DEFAULT_FAIR_PARAMS, pdas, TREDIO_FAUCET_PROGRAM_ADDRESS, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import { ACTION_VERSION, BLINK_UNSEEN_MS, type BlinkChain, blinkAmount, blinkRoutes, PAUSE_PERPS, SolanaBlinkChain } from "../src/api/blinks";
import { rateLimit } from "../src/api/rate-limit";

const NOW = Date.parse("2026-12-04T08:00:00Z");
const WALLET = "4Nd1mY2k1ZrxD8E9fPZ8D2SVkLW6EqFQ8mYV6Dsx9h3c";
const registry = address("DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc");
const usdcMint = address("3foYreJC49R3oCE1bUjcPjUDKkk1K9FFNzfB5x4N6egF");

function chain(over: Partial<BlinkChain> = {}): BlinkChain & { simulated: string[] } {
  const simulated: string[] = [];
  const base: BlinkChain = {
    trend: async (id) => (id.startsWith("person:jensen-huang") ? { identifier: "person:jensen-huang", name: "Jensen Huang", number: 20, slot: 3, status: "Active", index: 90.04, updatedAt: NOW / 1000 - 60 } : null),
    daySeries: async () => ({ id: 119n, address: await pdas.series(119n), market: address("7WYovdfeTKFxBJfXrXVP9xCaKLecYG9XbY4X3hnY6r3e"), expiry: NOW / 1000 + 20 * 3600, openedAt: NOW / 1000 - 4 * 3600, openingIndex: 90_000_000n }),
    bestAsks: async () => ({ up: 530, down: 480 }),
    holdings: async () => ({ account: null, walletUsdc: 0n, faucetLeft: 1_000_000_000n, lamports: 1_000_000_000n }),
    blockhash: async () => ({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 1_000n }),
    simulate: async (wire) => {
      simulated.push(wire);
      return { error: null, logs: [] };
    },
    confirmation: async () => "ok",
    position: async () => ({ up: 9_090_000n, down: 0n }),
    perpRequest: async () => ({ state: "pending-open", isLong: true, margin: 10_000_000n }),
    lookupTable: async () => null,
    paused: async () => 0,
    fairParams: async () => DEFAULT_FAIR_PARAMS,
  };
  return Object.assign({ ...base, ...over }, { simulated });
}
const routes = (c: BlinkChain) => blinkRoutes({ chain: c, cluster: "devnet", registry, usdcMint, appUrl: "https://app.tredio.bid", now: () => NOW });
const post = (app: ReturnType<typeof routes>, path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("Blinks (Solana Actions)", () => {
  test("a trend's action: its question, prices and buttons, readable from any origin with the Actions headers", async () => {
    const app = routes(chain());
    const pre = await app.request("/trend/person:jensen-huang", { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    const res = await app.request("/trend/person:jensen-huang");
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("x-action-version")).toBe(ACTION_VERSION);
    expect(res.headers.get("x-blockchain-ids")).toBe("solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
    const a = (await res.json()) as { type: string; icon: string; title: string; description: string; links: { actions: Array<{ label: string; href: string; parameters?: unknown[] }> } };
    expect(a.type).toBe("action");
    expect(a.icon).toBe("https://app.tredio.bid/t/person%3Ajensen-huang/blink-image");
    expect(a.title).toBe("Jensen Huang: attention 90.04");
    expect(a.description).toContain("Up 53¢, Down 48¢");
    expect(a.links.actions.map((x) => x.label)).toEqual(["Up 5 USDC", "Down 5 USDC", "Long 2x · 10 USDC", "Short 2x · 10 USDC", "Trade"]);
    expect(a.links.actions[0]!.href).toBe("/v1/actions/trend/person%3Ajensen-huang/up?amount=5");
    expect(a.links.actions[4]!.parameters).toHaveLength(2);
    expect((await app.request("/trend/topic:nothing")).status).toBe(404);
  });

  test("with nobody selling, the estimate uses the fair-value parameters the registry holds", async () => {
    const description = async (over: Partial<BlinkChain>) => ((await (await routes(chain({ bestAsks: async () => ({ up: null, down: null }), ...over })).request("/trend/person:jensen-huang")).json()) as { description: string }).description;
    const usual = await description({});
    expect(usual).toMatch(/Up about \d+¢, Down about \d+¢/);
    // A strong downward drift (the index fades) makes Up cheaper than the defaults say.
    const fading = await description({ fairParams: async () => ({ ...DEFAULT_FAIR_PARAMS, driftPerSec: -1 / 86_400 }) });
    const up = (d: string) => Number(/Up about (\d+)¢/.exec(d)![1]);
    expect(up(fading)).toBeLessThan(up(usual));
  });

  test("a new wallet's trade is one transaction it signs and pays: open, faucet, deposit and an Up order capped at the ask plus 2¢", async () => {
    const c = chain();
    const res = await post(routes(c), "/trend/person:jensen-huang/up?amount=5", { account: WALLET });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { type: string; transaction: string; message: string; links: { next: { type: string; href: string } } };
    expect(body.type).toBe("transaction");
    expect(body.message).toContain("at most 55¢ each");
    expect(body.message).toContain("opens your Tredio account");
    expect(body.message).toContain("draws 5 test USDC");
    expect(body.links.next).toEqual({ type: "post", href: "/v1/actions/trend/person%3Ajensen-huang/up/done?series=119" });
    const tx = getTransactionDecoder().decode(Buffer.from(body.transaction, "base64"));
    // The action builds v0 transactions.
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as V0CompiledTransactionMessage;
    // One signature slot, empty, for the wallet, which is also the fee payer.
    expect(Object.keys(tx.signatures)).toEqual([WALLET]);
    expect(Object.values(tx.signatures)[0]).toBeNull();
    expect(msg.staticAccounts[0]).toBe(address(WALLET));
    expect(msg.header.numSignerAccounts).toBe(1);
    const programs = msg.instructions.map((i) => msg.staticAccounts[i.programAddressIndex]);
    expect(programs.slice(2)).toEqual([TREDIO_PROGRAM_ADDRESS, TREDIO_FAUCET_PROGRAM_ADDRESS, TREDIO_PROGRAM_ADDRESS, TREDIO_PROGRAM_ADDRESS]);
    expect(Buffer.from(body.transaction, "base64").length).toBeLessThanOrEqual(1_232);
    // It was simulated before it was handed out.
    expect(c.simulated).toEqual([body.transaction]);
  });

  test("an account that holds enough trades alone; a perp request names the account's next position", async () => {
    const c = chain({ holdings: async () => ({ account: { usdc: 50_000_000n, perpSeq: 7n }, walletUsdc: 0n, faucetLeft: 0n, lamports: 50_000_000n }) });
    const res = await post(routes(c), "/trend/person:jensen-huang/long?amount=10", { account: WALLET });
    const body = (await res.json()) as { transaction: string; message: string; links: { next: { href: string } } };
    expect(body.message).toContain("2x long");
    expect(body.message).not.toContain("opens your Tredio account");
    expect(body.links.next.href).toBe("/v1/actions/trend/person%3Ajensen-huang/long/done?seq=7");
    const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(Buffer.from(body.transaction, "base64")).messageBytes) as V0CompiledTransactionMessage;
    expect(msg.instructions).toHaveLength(3);
    const position = await pdas.perpPosition(await pdas.walletAccount(address(WALLET)), 7n);
    expect(msg.staticAccounts).toContain(position);
  });

  test("a series that opened at the top of the scale is neither offered nor sold: its Up can never win", async () => {
    const top = chain({ daySeries: async () => ({ id: 120n, address: await pdas.series(120n), market: address("7WYovdfeTKFxBJfXrXVP9xCaKLecYG9XbY4X3hnY6r3e"), expiry: NOW / 1000 + 20 * 3600, openedAt: NOW / 1000 - 3600, openingIndex: 100_000_000n }) });
    const app = routes(top);
    const a = (await (await app.request("/trend/person:jensen-huang")).json()) as { links: { actions: Array<{ label: string }> } };
    expect(a.links.actions.map((x) => x.label)).toEqual(["Long 2x · 10 USDC", "Short 2x · 10 USDC", "Trade"]);
    const r = await post(app, "/trend/person:jensen-huang/up?amount=5", { account: WALLET });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { message: string }).message).toContain("24-hour series is not open");
  });

  test("while the program pauses perp opens, the Blink offers Up and Down only and refuses Long and Short before reading the wallet", async () => {
    let holdingsRead = 0;
    // Other areas' bits (book, reports) do not take the perp buttons away; the perps bit does.
    const other = routes(chain({ paused: async () => 1 << 2 }));
    const shown = (await (await other.request("/trend/person:jensen-huang")).json()) as { links: { actions: Array<{ label: string }> } };
    expect(shown.links.actions.map((x) => x.label)).toEqual(["Up 5 USDC", "Down 5 USDC", "Long 2x · 10 USDC", "Short 2x · 10 USDC", "Trade"]);
    const app = routes(
      chain({
        paused: async () => PAUSE_PERPS | (1 << 4),
        holdings: async () => (holdingsRead++, { account: null, walletUsdc: 0n, faucetLeft: 1_000_000_000n, lamports: 1_000_000_000n }),
        bestAsks: async () => ({ up: null, down: 480 }),
      }),
    );
    const a = (await (await app.request("/trend/person:jensen-huang")).json()) as { description: string; links: { actions: Array<{ label: string; parameters?: Array<{ name: string; label: string; options?: Array<{ value: string }> }> }> } };
    expect(a.links.actions.map((x) => x.label)).toEqual(["Up 5 USDC", "Down 5 USDC", "Trade"]);
    const kind = a.links.actions[2]!.parameters!.find((p) => p.name === "kind")!;
    expect(kind.label).toBe("Up or Down");
    expect(kind.options!.map((o) => o.value)).toEqual(["up", "down"]);
    expect(a.description).not.toContain("2x attention perp");
    expect(a.description).toContain("New attention perps are paused");
    for (const side of ["long", "short"]) {
      const r = await post(app, `/trend/person:jensen-huang/${side}?amount=10`, { account: WALLET });
      expect(r.status).toBe(422);
      expect(((await r.json()) as { message: string }).message).toBe("New attention perps are paused on Tredio for now; open ones still close and settle. Up and Down on Jensen Huang still trade.");
    }
    expect(holdingsRead).toBe(0);
    // Up and Down still trade, and a side nobody sells no longer points at a perp.
    expect((await post(app, "/trend/person:jensen-huang/down?amount=5", { account: WALLET })).status).toBe(200);
    const none = await post(app, "/trend/person:jensen-huang/up?amount=5", { account: WALLET });
    expect(((await none.json()) as { message: string }).message).toBe("Nobody is selling Up on Jensen Huang right now; try the other side.");
  });

  test("refusals say what to do: an amount out of range, an unknown kind, no wallet, no SOL, nobody selling, a failing simulation", async () => {
    const app = routes(chain());
    const msg = async (r: Response) => ((await r.json()) as { message: string }).message;
    expect(await msg(await post(app, "/trend/person:jensen-huang/up?amount=0.5", { account: WALLET }))).toBe("Choose an amount from 1 to 250 USDC.");
    expect(await msg(await post(app, "/trend/person:jensen-huang/sideways?amount=5", { account: WALLET }))).toBe("Choose Up, Down, Long or Short.");
    expect(await msg(await post(app, "/trend/person:jensen-huang/up?amount=5", { account: "not-a-key" }))).toBe("The request names no wallet (account).");
    const poor = routes(chain({ holdings: async () => ({ account: null, walletUsdc: 0n, faucetLeft: 1_000_000_000n, lamports: 1_000n }) }));
    expect(await msg(await post(poor, "/trend/person:jensen-huang/up?amount=5", { account: WALLET }))).toContain("needs a little devnet SOL");
    const empty = routes(chain({ bestAsks: async () => ({ up: null, down: 480 }) }));
    expect(await msg(await post(empty, "/trend/person:jensen-huang/up?amount=5", { account: WALLET }))).toContain("Nobody is selling Up");
    const failing = routes(chain({ simulate: async () => ({ error: "IndexStale", logs: [] }) }));
    const r = await post(failing, "/trend/person:jensen-huang/down?amount=5", { account: WALLET });
    expect(r.status).toBe(422);
    expect(await msg(r)).toContain("would fail now (IndexStale)");
    expect(blinkAmount("2.5")).toBe(2_500_000n);
    expect(blinkAmount("1e3")).toBeNull();
  });

  test("after the transaction lands, the next card says what the wallet holds", async () => {
    const app = routes(chain());
    const sig = "5DB5kKvcrahz67SCWEKwkJgk2rmpPr3CUZSa9oKSmT3ZqTspermRYG84i6tn8TXeUJSgk5EBrXE6XQTsDTM9CHVz";
    const up = (await (await post(app, "/trend/person:jensen-huang/up/done?series=119", { account: WALLET, signature: sig })).json()) as { type: string; title: string };
    expect(up).toMatchObject({ type: "completed", title: "You hold 9.09 Up" });
    const long = (await (await post(app, "/trend/person:jensen-huang/long/done?seq=7", { account: WALLET, signature: sig })).json()) as { title: string };
    expect(long.title).toBe("Long 2x requested");
    const failed = routes(chain({ confirmation: async () => ({ error: "IndexStale" }) }));
    const f = (await (await post(failed, "/trend/person:jensen-huang/up/done?series=119", { account: WALLET, signature: sig })).json()) as { title: string };
    expect(f.title).toBe("The trade did not go through");
  });

  test("a signature Solana does not show is answered as sent after a few seconds, and callbacks have a daily cap per caller (review, round 8)", async () => {
    const sig = "5DB5kKvcrahz67SCWEKwkJgk2rmpPr3CUZSa9oKSmT3ZqTspermRYG84i6tn8TXeUJSgk5EBrXE6XQTsDTM9CHVz";
    const asked: number[] = [];
    const app = blinkRoutes({
      chain: chain({ confirmation: async (_s, _ms, unseenMs) => (asked.push(unseenMs), "unknown") }),
      cluster: "devnet",
      registry,
      usdcMint,
      appUrl: "https://app.tredio.bid",
      now: () => NOW,
      doneLimit: rateLimit(2, 86_400_000, () => "one caller", () => NOW),
    });
    const done = () => post(app, "/trend/person:jensen-huang/up/done?series=119", { account: WALLET, signature: sig });
    expect(((await (await done()).json()) as { title: string }).title).toBe("Sent");
    expect(asked).toEqual([BLINK_UNSEEN_MS]);
    expect((await done()).status).toBe(200);
    const third = await done();
    expect(third.status).toBe(429);
    expect(((await third.json()) as { message: string }).message).toBe("Too many requests from here; try again later today.");
    // Building trades is not counted against the callbacks' cap.
    expect((await app.request("/trend/person:jensen-huang")).status).toBe(200);
  });

  test("the chain reader stops looking for a signature Solana does not show once the unseen wait is over, well before the full wait", async () => {
    let calls = 0;
    const rpc = { getSignatureStatuses: () => ({ send: async () => (calls++, { value: [null] }) }) } as never;
    const reader = new SolanaBlinkChain(rpc, { trends: async () => [], name: async (i) => i, usdcMint, lookupTable: null, faucetDailyLimit: 0n, config: registry, registry });
    const started = Date.now();
    expect(await reader.confirmation("x", 20_000, 1)).toBe("unknown");
    expect(calls).toBeLessThanOrEqual(2);
    expect(Date.now() - started).toBeLessThan(3_500);
  });
});
