// An x402 facilitator for Solana ("exact" scheme): the payer signs a USDC transfer to the
// resource's `payTo`, and the sponsor co-signs as fee payer and settles it, so an agent paying for
// data needs no SOL. It settles only payments to the treasury in the configured USDC mint, so the
// sponsor never pays fees for anyone else's service.
import type { KeyPairSigner } from "@solana/kit";
import { x402Facilitator } from "@x402/core/facilitator";
import { registerExactSvmScheme } from "@x402/svm/exact/facilitator";
import { toFacilitatorSvmSigner } from "@x402/svm";
import { Hono } from "hono";
import { Window } from "./sponsor";

export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

export interface X402Options {
  network: string;
  /** The only recipient payments may go to (the treasury wallet). */
  payTo: string;
  /** The only asset accepted (the USDC mint). */
  asset: string;
  /** Settlements per minute, all payers together. */
  perMinute: number;
}

interface Requirements {
  scheme?: string;
  network?: string;
  payTo?: string;
  asset?: string;
}

export function allowedRequirements(r: Requirements | undefined, o: X402Options): string | null {
  if (!r) return "missing payment requirements";
  if (r.scheme !== "exact") return "only the exact scheme is settled here";
  if (r.network !== o.network) return `only ${o.network} is settled here`;
  if (r.payTo !== o.payTo) return "only payments to Tredio's treasury are settled here";
  if (r.asset !== o.asset) return "only Tredio's USDC is settled here";
  return null;
}

export function x402Routes(rpcUrl: string, sponsor: KeyPairSigner, o: X402Options, log: (f: Record<string, unknown>, m: string) => void) {
  const facilitator = new x402Facilitator();
  registerExactSvmScheme(facilitator, { signer: toFacilitatorSvmSigner(sponsor, { defaultRpcUrl: rpcUrl }), networks: o.network as never, transactionVersions: [0] });
  const minute = new Window(60_000);
  const stats = { verified: 0, settled: 0, refused: 0 };
  const app = new Hono();
  app.get("/supported", (c) => c.json(facilitator.getSupported()));
  const handle = (settle: boolean) => async (c: import("hono").Context) => {
    const body = (await c.req.json().catch(() => null)) as { paymentPayload?: unknown; paymentRequirements?: Requirements } | null;
    const reason = allowedRequirements(body?.paymentRequirements, o);
    if (reason || !body?.paymentPayload) {
      stats.refused++;
      return c.json({ isValid: false, success: false, invalidReason: reason ?? "missing payment payload", errorReason: reason ?? "missing payment payload" }, 400);
    }
    if (settle) {
      if (minute.sum("settle") >= o.perMinute) return c.json({ success: false, errorReason: "the facilitator is busy; try again shortly" }, 429);
      minute.add("settle");
      const r = await facilitator.settle(body.paymentPayload as never, body.paymentRequirements as never);
      if ((r as { success?: boolean }).success) stats.settled++;
      log({ settle: r }, "x402 settle");
      return c.json(r);
    }
    stats.verified++;
    const v = await facilitator.verify(body.paymentPayload as never, body.paymentRequirements as never);
    if (!(v as { isValid?: boolean }).isValid) log({ verify: v }, "x402 payment refused");
    return c.json(v);
  };
  app.post("/verify", handle(false));
  app.post("/settle", handle(true));
  return { app, stats };
}
