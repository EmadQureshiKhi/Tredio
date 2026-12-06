import { describe, expect, test } from "bun:test";
import { AccountRole, type Address, createNoopSigner } from "@solana/kit";
import { pdas, tredio } from "@tredio/sdk/browser";
import { cancelOrder, closePosition, collectSeat, mintSets, placeOrder, requestOpen } from "../src/lib/trade/builders";
import { acceptableIndex, band, cost, effectiveTick, feeOn, levelsOf, liquidationIndex, mid, openTerms, PAUSE_PERPS, parseAmount, perpOpensPaused, roomOnSide, sizeForBudget, sweep, toLots } from "../src/lib/trade/math";
import { DEPLOYMENT } from "../src/lib/config";

// Asks: 2 tokens at 0.400, 3 at 0.450 (two orders). Bids: 1 at 0.380, 5 at 0.350 (raw, 6 decimals).
const asks = [
  { tick: 400, size: 2_000_000n },
  { tick: 450, size: 1_000_000n },
  { tick: 450, size: 2_000_000n },
];
const bids = [
  { tick: 380, size: 1_000_000n },
  { tick: 350, size: 5_000_000n },
];
const FEE = 20;

describe("order book quotes, as the program sweeps the book", () => {
  test("cost and fee round as book.rs does", () => {
    expect(cost(2_000_000n, 400)).toBe(800_000n);
    expect(cost(1_999n, 400)).toBe(400n);
    expect(feeOn(800_000n, FEE)).toBe(1_600n);
    // The program rounds the fee up, so even a dust fill pays one micro-USDC (book.rs, F1 in the audit).
    expect(feeOn(49n, FEE)).toBe(1n);
    expect(feeOn(0n, FEE)).toBe(0n);
    expect(toLots(1_234_567n)).toBe(1_234_000n);
  });

  test("a buy walks the asks best first, one fill per resting order, up to its limit", () => {
    const q = sweep(asks, "buy", 4_000_000n, 999, FEE);
    expect(q.filled).toBe(4_000_000n);
    expect(q.usdc).toBe(800_000n + 900_000n);
    expect(q.fee).toBe(1_600n + 900n + 900n);
    expect(q.worstTick).toBe(450);
    expect(q.partial).toBe(false);
    const capped = sweep(asks, "buy", 4_000_000n, 420, FEE);
    expect(capped.filled).toBe(2_000_000n);
    expect(capped.partial).toBe(true);
    // The fill cap counts resting orders, as `max_fills` does.
    expect(sweep(asks, "buy", 5_000_000n, 999, FEE, 2).filled).toBe(3_000_000n);
  });

  test("a sell fills the bids down to its limit", () => {
    const q = sweep(bids, "sell", 3_000_000n, 340, FEE);
    expect(q.filled).toBe(3_000_000n);
    expect(q.usdc).toBe(380_000n + 700_000n);
    expect(sweep(bids, "sell", 3_000_000n, 360, FEE).filled).toBe(1_000_000n);
  });

  test("a budget buys whole lots and never spends more than it holds, fee included", () => {
    const budget = 1_000_000n;
    const size = sizeForBudget(asks, budget, 999, FEE);
    const q = sweep(asks, "buy", size, 999, FEE);
    expect(q.usdc + q.fee).toBeLessThanOrEqual(budget);
    expect(size % 1_000n).toBe(0n);
    // It leaves less than two lots' worth unspent (the per-lot fee rounds up, so it stays safe).
    expect(budget - (q.usdc + q.fee)).toBeLessThan(2n * 451n);
  });

  test("levels group resting orders by price; mid is between the best of each side", () => {
    expect(levelsOf(asks)).toEqual([
      { tick: 400, size: 2_000_000n, orders: 1 },
      { tick: 450, size: 3_000_000n, orders: 2 },
    ]);
    expect(mid(bids, asks)).toEqual({ bid: 380, ask: 400, mid: 390 });
    expect(mid([], asks).mid).toBe(400);
  });
});

describe("the session band, as book.rs anchors session orders", () => {
  test("a requested tick can only tighten the band (the program's vectors)", () => {
    const b = { buyMax: 600, sellMin: 400 };
    expect(effectiveTick("buy", 999, b)).toBe(600);
    expect(effectiveTick("buy", 580, b)).toBe(580);
    expect(effectiveTick("sell", 1, b)).toBe(400);
    expect(effectiveTick("sell", 450, b)).toBe(450);
  });

  test("Up and Down bands mirror each other around the attention-implied value", () => {
    const index = 50_000_000n;
    const up = band("up", index, index, 900);
    const down = band("down", index, index, 900);
    expect(up.fair + down.fair).toBe(1_000_000n);
    expect(up.buyMax).toBe(Number((up.fair + 100_000n) / 1_000n));
    expect(up.sellMin).toBe(Number((up.fair - 100_000n + 999n) / 1_000n));
    // At the money with time left, Up is worth less than half (a tie goes Down).
    expect(up.fair).toBeLessThan(500_000n);
    // Far above the opening at expiry, Up is capped at 0.98.
    expect(band("up", 90_000_000n, 40_000_000n, 0).fair).toBe(980_000n);
  });
});

describe("attention perps, as perps.rs opens them", () => {
  test("open terms match the program's vectors", () => {
    expect(openTerms(100_000_000n, 30_000, 50_000_000n)).toEqual({ net: 99_700_897n, fee: 299_103n, notional: 299_102_691n, qty: 5_982_053_820_000_000_000n });
    expect(openTerms(100_000_000n, 10_000, 50_000_000n)).toEqual({ net: 99_900_099n, fee: 99_901n, notional: 99_900_099n, qty: 1_998_001_980_000_000_000n });
  });

  test("a long liquidates below its entry, a short above, and a request's limit sits beyond the index", () => {
    const { qty, net } = openTerms(10_000_000n, 30_000, 40_000_000n);
    expect(liquidationIndex(true, qty, 40_000_000n, net)! < 40_000_000n).toBe(true);
    expect(liquidationIndex(false, qty, 40_000_000n, net)! > 40_000_000n).toBe(true);
    expect(acceptableIndex(true, true, 40_000_000n, 5)).toBe(42_000_000n);
    expect(acceptableIndex(true, false, 40_000_000n, 5)).toBe(38_000_000n);
    expect(acceptableIndex(false, true, 40_000_000n, 5)).toBe(38_000_000n);
  });

  test("the room a side has left is its cap, scaled by attention, less its exposure", () => {
    const pool = { cash: 1_000_000_000n, maxOiPerSide: 1_000_000_000_000n };
    const P = 1_000_000n;
    // At 50 points the cap is the pool's cash: 1,000 USDC. Longs hold 300 USDC of position size there (6 contracts).
    const market = { longQty: 6_000_000_000_000_000_000n, shortQty: 0n };
    expect(roomOnSide(pool, market, true, 50n * P, 1)).toBe(700_000_000n);
    expect(roomOnSide(pool, market, false, 50n * P, 1)).toBe(1_000_000_000n);
    expect(roomOnSide(pool, null, true, 50n * P, 1)).toBe(1_000_000_000n);
    // Little attention still leaves a fifth of the full cap; a side past its cap has no room, never less.
    expect(roomOnSide(pool, null, false, 10n * P, 1)).toBe(400_000_000n);
    // A long at 10 points could gain 90 a contract: it may add 400 x 10 / 90 USDC of position size.
    expect(roomOnSide(pool, null, true, 10n * P, 1)).toBe(44_444_444n);
    expect(roomOnSide(pool, { longQty: 25_000_000_000_000_000_000n, shortQty: 0n }, true, 50n * P, 1)).toBe(0n);
    // The live trends share the pool: with four, a side at 50 points has a quarter of the room.
    expect(roomOnSide(pool, null, true, 50n * P, 4)).toBe(250_000_000n);
    // The admin's ceiling wins over the attention cap.
    expect(roomOnSide({ cash: 1_000_000_000n, maxOiPerSide: 500_000_000n }, null, true, 100n * P, 1)).toBe(500_000_000n);
  });

  test("amounts parse exactly, without floating point", () => {
    expect(parseAmount("12.5")).toBe(12_500_000n);
    expect(parseAmount("0.000001")).toBe(1n);
    expect(parseAmount("1,000")).toBe(1_000_000_000n);
    expect(parseAmount("abc")).toBeNull();
    expect(parseAmount(".")).toBeNull();
  });
});

describe("instruction builders", () => {
  const account = "9A689tQnGpDbEYxunvBokJuKoe1VN5zQULkGkhNYwgLY" as Address;
  const signer = createNoopSigner("5SoKEUZBNTdg9eBC7WeokysGj3WTHyV7KZG6iLCdv5CM" as Address);
  const payer = createNoopSigner(DEPLOYMENT.roles.sponsor);
  const series = { id: 7n, address: "DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc" as Address, market: "7WYovdfeTKFxBJfXrXVP9xCaKLecYG9XbY4X3hnY6r3e" as Address };
  const signerOf = (ix: { accounts?: readonly { address: string; role: AccountRole }[] }, address: string) => ix.accounts?.find((a) => a.address === address)?.role;

  test("an order names the series, its market, the position PDA, the session as signer and the sponsor as payer", async () => {
    const [ix] = await placeOrder(series, { side: "down", dir: "buy", tick: 420, size: 5_000_000n, tif: "ioc" })({ account, signer, payer });
    expect(ix!.programAddress).toBe(DEPLOYMENT.programs.tredio);
    const data = tredio.getPlaceInstructionDataDecoder().decode(ix!.data!);
    expect(data).toMatchObject({ side: 1, dir: 0, tick: 420, size: 5_000_000n, tif: 2, maxFills: 40 });
    const addresses = ix!.accounts!.map((a) => a.address);
    expect(addresses).toContain(series.market);
    expect(addresses).toContain(await pdas.position(account, 7n));
    expect(signerOf(ix!, signer.address)).toBe(AccountRole.READONLY_SIGNER);
    expect(signerOf(ix!, payer.address)).toBe(AccountRole.WRITABLE_SIGNER);
  });

  test("an order that may take the weakest seat names its owner's account and position, writable, after the program's own accounts", async () => {
    const owner = "8Y6p2utz4KwTVkNDHwvuTSWmdxgVVi8jEPv42Qv19QvU" as Address;
    const [plain] = await placeOrder(series, { side: "up", dir: "buy", tick: 450, size: 1_000_000n, tif: "gtc" })({ account, signer, payer });
    const [taking] = await placeOrder(series, { side: "up", dir: "buy", tick: 450, size: 1_000_000n, tif: "gtc" }, owner)({ account, signer, payer });
    expect(taking!.accounts!.slice(0, plain!.accounts!.length)).toEqual(plain!.accounts!);
    expect(taking!.accounts!.slice(plain!.accounts!.length)).toEqual([
      { address: owner, role: AccountRole.WRITABLE },
      { address: await pdas.position(owner, 7n), role: AccountRole.WRITABLE },
    ]);
    // Its own account is never named as the seat to take.
    const [own] = await placeOrder(series, { side: "up", dir: "buy", tick: 450, size: 1_000_000n, tif: "gtc" }, account)({ account, signer, payer });
    expect(own!.accounts!.length).toBe(plain!.accounts!.length);
  });

  test("post-only and cancels carry the program's numbers", async () => {
    const [post] = await placeOrder(series, { side: "up", dir: "sell", tick: 610, size: 1_000n, tif: "postOnly" })({ account, signer, payer });
    expect(tredio.getPlaceInstructionDataDecoder().decode(post!.data!)).toMatchObject({ side: 0, dir: 1, tif: 1 });
    const [cancel] = await cancelOrder(series, { side: "up", dir: "sell", seq: 12n })({ account, signer, payer });
    expect(tredio.getCancelInstructionDataDecoder().decode(cancel!.data!)).toMatchObject({ side: 0, dir: 1, seq: 12n });
  });

  test("pairs and perp requests use the account's PDAs", async () => {
    const [mint] = await mintSets(series, 3_000_000n)({ account, signer, payer });
    expect(tredio.getMintSetsInstructionDataDecoder().decode(mint!.data!).amount).toBe(3_000_000n);
    const [open] = await requestOpen({ trendNumber: 4, slot: 3, seq: 9n, isLong: true, margin: 20_000_000n, leverageBps: 20_000, acceptableIndex: 42_000_000n })({ account, signer, payer });
    expect(open!.accounts!.map((a) => a.address)).toContain(await pdas.perpPosition(account, 9n));
    expect(tredio.getRequestOpenInstructionDataDecoder().decode(open!.data!)).toMatchObject({ trendNumber: 4, slot: 3, isLong: true, margin: 20_000_000n, leverageBps: 20_000, acceptableIndex: 42_000_000n });
  });

  test("permissionless collect and close carry the session as an extra signer, so the sponsor pays for them", async () => {
    const [collect] = await collectSeat(series)({ account, signer, payer });
    expect(signerOf(collect!, signer.address)).toBe(AccountRole.READONLY_SIGNER);
    expect(signerOf(collect!, payer.address)).toBe(AccountRole.WRITABLE_SIGNER);
    // The program's own accounts come first, in order; the extra signer is last.
    expect(collect!.accounts!.at(-1)!.address).toBe(signer.address);
    const [close] = await closePosition(series, payer.address)({ account, signer, payer });
    expect(close!.accounts!.at(-1)!.address).toBe(signer.address);
    expect(signerOf(close!, signer.address)).toBe(AccountRole.READONLY_SIGNER);
  });
});

describe("pauses", () => {
  test("only the config's perps bit pauses perp opens, whatever else is paused", () => {
    expect(perpOpensPaused(undefined)).toBe(false);
    expect(perpOpensPaused(0)).toBe(false);
    // Accounts, series, the book and reports each have their own bit (state.rs `pause`).
    expect(perpOpensPaused(0b10111)).toBe(false);
    expect(perpOpensPaused(PAUSE_PERPS)).toBe(true);
    expect(perpOpensPaused(PAUSE_PERPS | 0b10000)).toBe(true);
  });
});
