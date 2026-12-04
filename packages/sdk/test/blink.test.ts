import { describe, expect, test } from "bun:test";
import { createNoopSigner, address } from "@solana/kit";
import { blinkAcceptableIndex, blinkInstructions, blinkOrder, blinkTick, BLINK_LOT, BLINK_MAX_TICK, planBlinkFunding } from "../src/blink";
import { pdas } from "../src/pdas";
import { TREDIO_PROGRAM_ADDRESS } from "../src/generated/tredio/programs";
import { TREDIO_FAUCET_PROGRAM_ADDRESS } from "../src/generated/faucet/programs";

const USDC = 1_000_000n;

describe("Blink trades", () => {
  test("the USDC a trade needs comes from the account, then the wallet, then whole USDC from the faucet", () => {
    // Enough in the account: nothing moves.
    expect(planBlinkFunding(5n * USDC, { account: { usdc: 9n * USDC, perpSeq: 0n }, walletUsdc: 0n, faucetLeft: 0n })).toEqual({ open: false, drip: 0n, deposit: 0n });
    // The account holds 2, the wallet 10: 3 comes from the wallet.
    expect(planBlinkFunding(5n * USDC, { account: { usdc: 2n * USDC, perpSeq: 0n }, walletUsdc: 10n * USDC, faucetLeft: 1_000n * USDC })).toEqual({ open: false, drip: 0n, deposit: 3n * USDC });
    // A new wallet with 0.4 USDC: the account opens, the faucet gives 5 (whole USDC), all 5 is deposited.
    expect(planBlinkFunding(5n * USDC, { account: null, walletUsdc: 400_000n, faucetLeft: 1_000n * USDC })).toEqual({ open: true, drip: 5n * USDC, deposit: 5n * USDC });
    // A fraction rounds the drip up to a whole USDC.
    expect(planBlinkFunding(4_500_000n, { account: null, walletUsdc: 0n, faucetLeft: 1_000n * USDC })).toEqual({ open: true, drip: 5n * USDC, deposit: 4_500_000n });
    // More than the faucet's day, or no faucet at all (mainnet): refused with a reason.
    expect(planBlinkFunding(50n * USDC, { account: null, walletUsdc: 0n, faucetLeft: 10n * USDC })).toEqual({ error: "This trade needs more test USDC than the faucet gives this wallet today." });
    expect(planBlinkFunding(5n * USDC, { account: null, walletUsdc: 0n, faucetLeft: 0n })).toEqual({ error: "This wallet and its Tredio account hold too little USDC for this trade." });
  });

  test("an Up or Down order costs at most the amount at its price cap, in whole lots, and never pays above 99¢", () => {
    expect(blinkTick(null)).toBeNull();
    expect(blinkTick(530)).toBe(550);
    expect(blinkTick(985)).toBe(BLINK_MAX_TICK);
    // 5 USDC at 55¢: 9,090 lots (9.09 tokens) costing 4.9995 USDC.
    const o = blinkOrder(5n * USDC, 550);
    expect(o).toEqual({ size: 9_090n * BLINK_LOT, cost: 4_999_500n });
    expect(o.cost <= 5n * USDC).toBe(true);
  });

  test("a perp request fills only within 5% of today's index", () => {
    expect(blinkAcceptableIndex(true, 40_000_000n)).toBe(42_000_000n);
    expect(blinkAcceptableIndex(false, 40_000_000n)).toBe(38_000_000n);
  });

  test("one transaction opens the account, draws, deposits and trades, with the wallet signing and paying for all of it", async () => {
    // Any address will do as the wallet for the instructions' shape.
    const wallet = createNoopSigner(await pdas.trend(424_242));
    const registry = address("DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc");
    const usdcMint = address("3foYreJC49R3oCE1bUjcPjUDKkk1K9FFNzfB5x4N6egF");
    const series = { id: 119n, address: await pdas.series(119n), market: address("Bnep9tt2Kk2bvw1utSWkmd9B73we3c2KppLa9jo4oJ5m") };
    const ixs = await blinkInstructions({ wallet, registry, usdcMint, funding: { open: true, drip: 5n * USDC, deposit: 5n * USDC }, trade: { kind: "up", series, tick: 550, size: 9_090n * BLINK_LOT } });
    expect(ixs.map((i) => i.programAddress as string)).toEqual([
      "ComputeBudget111111111111111111111111111111",
      "ComputeBudget111111111111111111111111111111",
      TREDIO_PROGRAM_ADDRESS,
      TREDIO_FAUCET_PROGRAM_ADDRESS,
      TREDIO_PROGRAM_ADDRESS,
      TREDIO_PROGRAM_ADDRESS,
    ]);
    // The wallet is the only signer anywhere, and the account the order trades for is the wallet's own.
    const signers = new Set(ixs.flatMap((i) => (i.accounts ?? []).filter((a) => a.role >= 2).map((a) => a.address)));
    expect([...signers]).toEqual([wallet.address]);
    const account = await pdas.walletAccount(wallet.address);
    expect(ixs[5]!.accounts!.some((a) => a.address === account)).toBe(true);
    // An account that exists and holds enough: the budget and the trade alone.
    const perp = await blinkInstructions({ wallet, registry, usdcMint, funding: { open: false, drip: 0n, deposit: 0n }, trade: { kind: "long", trendNumber: 20, slot: 3, perpSeq: 4n, margin: 10n * USDC, acceptableIndex: 94_500_000n } });
    expect(perp).toHaveLength(3);
    expect(perp[2]!.accounts!.some((a) => a.address === account)).toBe(true);
  });
});
