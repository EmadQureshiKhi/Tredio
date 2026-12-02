// The x402 client's checks before it pays, against a 402 built with @x402/core's own encoder.
import { describe, expect, test } from "bun:test";
import { generateKeyPairSigner } from "@solana/kit";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { acceptsOf, payAndFetch, X402_NETWORK } from "../src/x402";

const MINT = "3foYreJC49R3oCE1bUjcPjUDKkk1K9FFNzfB5x4N6egF";
const TREASURY = "FLmgpNmij9jAGNDzSGZnK7nCTqBwdZqNtBJkBMwiufu5";

function paywall(amount: string, asset = MINT) {
  const required = {
    x402Version: 2,
    error: "Payment required",
    resource: { url: "http://api.test/v1/x402/trends/topic:x/history", description: "history", mimeType: "application/json" },
    accepts: [{ scheme: "exact", network: X402_NETWORK.devnet, amount, asset, payTo: TREASURY, maxTimeoutSeconds: 60, extra: { feePayer: TREASURY } }],
  };
  return (async () => new Response("{}", { status: 402, headers: { "payment-required": encodePaymentRequiredHeader(required as never) } })) as unknown as typeof fetch;
}

describe("x402 purchases", () => {
  test("reads the payment options from the v2 header", async () => {
    const res = await paywall("10000")("http://x");
    const accepts = await acceptsOf(res);
    expect(accepts[0]).toMatchObject({ scheme: "exact", network: X402_NETWORK.devnet, asset: MINT, amount: "10000" });
  });
  test("refuses a price above the maximum before paying", async () => {
    const payer = await generateKeyPairSigner();
    await expect(payAndFetch("http://x", { payer, maxAmount: 50_000n, rpcUrl: "http://127.0.0.1:1" }, "devnet", MINT, paywall("60000"))).rejects.toThrow("above TREDIO_X402_MAX_USDC");
  });
  test("refuses another asset", async () => {
    const payer = await generateKeyPairSigner();
    await expect(payAndFetch("http://x", { payer, maxAmount: 50_000n, rpcUrl: "http://127.0.0.1:1" }, "devnet", MINT, paywall("10000", TREASURY))).rejects.toThrow("pays only USDC");
  });
  test("a free answer is passed through without paying", async () => {
    const payer = await generateKeyPairSigner();
    const free = (async () => Response.json({ ok: 1 })) as unknown as typeof fetch;
    const r = await payAndFetch("http://x", { payer, maxAmount: 1n, rpcUrl: "http://127.0.0.1:1" }, "devnet", MINT, free);
    expect(r.paid).toBe(false);
    expect(r.body).toEqual({ ok: 1 });
  });
});
