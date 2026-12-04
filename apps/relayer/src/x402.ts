// An x402 facilitator for Solana ("exact" scheme): the payer signs a USDC transfer to the
// resource's `payTo`, and the sponsor co-signs as fee payer and settles it, so an agent paying for
// data needs no SOL. It settles only payments to the treasury in the configured USDC mint, so the
// sponsor never pays fees for anyone else's service. The payer picks the transaction's compute price
// and limit, which the sponsor pays for: they are bounded by the sponsor's own limits, a payment
// must be worth at least a floor, and each settlement's worst-case fee counts against the same
// hourly and daily budgets as sponsored transactions.
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, type KeyPairSigner } from "@solana/kit";
import { x402Facilitator } from "@x402/core/facilitator";
import { ExactSvmScheme } from "@x402/svm/exact/facilitator";
import { toFacilitatorSvmSigner } from "@x402/svm";
import { type Context, Hono } from "hono";
import { COMPUTE_BUDGET, type Hold, LAMPORTS_PER_SIGNATURE, priorityFee, redact, SponsorError, Window } from "./sponsor";

export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/**
 * The most compute units a payment may ask for. A USDC transfer with a memo uses about 20,000 (the
 * x402 client asks for 20,000), so 100,000 leaves room for a wallet's guard instructions while the
 * priority fee the sponsor pays stays at most 20,000 lamports at the default price cap (200,000).
 */
export const X402_MAX_COMPUTE_UNITS = 100_000;

export interface X402Options {
  network: string;
  /** The only recipient payments may go to (the treasury wallet). */
  payTo: string;
  /** The only asset accepted (the USDC mint). */
  asset: string;
  /** Settlements per minute, all payers together. */
  perMinute: number;
  /** The highest compute unit price paid for (micro-lamports): the sponsor's own limit. */
  maxMicroLamportsPerCu: bigint;
  /** The smallest payment settled, in the asset's units (1,000 is 0.001 USDC). */
  minAmount: bigint;
}

/** Where a settlement's worst-case fee is held and booked (the sponsor's hourly and daily budgets). */
export interface SpendBudget {
  reserve(lamports: number): Hold;
}

interface Requirements {
  scheme?: string;
  network?: string;
  payTo?: string;
  asset?: string;
  /** x402 version 2 names the price `amount`, version 1 `maxAmountRequired`. */
  amount?: unknown;
  maxAmountRequired?: unknown;
}

export function allowedRequirements(r: Requirements | undefined, o: X402Options): string | null {
  if (!r) return "missing payment requirements";
  if (r.scheme !== "exact") return "only the exact scheme is settled here";
  if (r.network !== o.network) return `only ${o.network} is settled here`;
  if (r.payTo !== o.payTo) return "only payments to Tredio's treasury are settled here";
  if (r.asset !== o.asset) return "only Tredio's USDC is settled here";
  // Every amount field present must reach the floor, so one field cannot pass it while the library reads the other.
  const amounts = [r.amount, r.maxAmountRequired].filter((a) => a !== undefined);
  if (!amounts.length) return "missing the payment amount";
  for (const a of amounts) {
    if (typeof a !== "string" || !/^\d{1,30}$/.test(a)) return "the payment amount is not a whole number of units";
    if (BigInt(a) < o.minAmount) return `only payments of at least ${o.minAmount} units are settled here`;
  }
  return null;
}

/**
 * What settling a payment can cost the sponsor at most (lamports), read from the transaction the
 * library signs (`paymentPayload.payload.transaction`), or why it is refused. The transaction must
 * set its compute unit limit and price once each (and nothing else of the compute budget), within
 * `X402_MAX_COMPUTE_UNITS` and the sponsor's price cap, and name the fee payer in no instruction.
 */
export function paymentCost(paymentPayload: unknown, o: Pick<X402Options, "maxMicroLamportsPerCu">): { lamports: number } | { reason: string } {
  const p = paymentPayload as { x402Version?: unknown; payload?: { transaction?: unknown } } | null | undefined;
  if (!p || typeof p !== "object") return { reason: "missing payment payload" };
  if (p.x402Version !== 2) return { reason: "only x402 version 2 payments are settled here" };
  const wire = p.payload?.transaction;
  if (typeof wire !== "string" || !wire) return { reason: "the payment carries no transaction" };
  let message: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>;
  try {
    // Decoded the way the library decodes it, so both read the same bytes.
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  } catch {
    return { reason: "the payment's transaction cannot be decoded" };
  }
  if (!("instructions" in message)) return { reason: "only legacy and version 0 transactions are settled here" };
  // The fee payer (static key 0, the sponsor) pays the fee and nothing else. Named in an instruction (a
  // memo's signer, say), its signature would stand behind that instruction too; the library refuses it
  // only as the transfer's authority and in guard instructions, and no payment needs it anywhere.
  if (message.instructions.some((ix) => (ix.accountIndices ?? []).includes(0))) return { reason: "the fee payer may not appear in the payment's instructions" };
  let units: number | null = null;
  let price: bigint | null = null;
  for (const ix of message.instructions) {
    if (message.staticAccounts[ix.programAddressIndex] !== COMPUTE_BUDGET) continue;
    const d = ix.data ?? new Uint8Array();
    if (d[0] === 2 && d.length === 5 && units === null) units = Buffer.from(d).readUInt32LE(1);
    else if (d[0] === 3 && d.length === 9 && price === null) price = Buffer.from(d).readBigUInt64LE(1);
    else return { reason: "a payment sets its compute unit limit and price once each, and nothing else of the compute budget" };
  }
  if (units === null || price === null) return { reason: "a payment must set its compute unit limit and price" };
  if (units > X402_MAX_COMPUTE_UNITS) return { reason: `compute unit limit above ${X402_MAX_COMPUTE_UNITS}` };
  if (price > o.maxMicroLamportsPerCu) return { reason: "compute price above the sponsor's limit" };
  return { lamports: LAMPORTS_PER_SIGNATURE * message.header.numSignerAccounts + priorityFee(price, units) };
}

export function x402Routes(rpcUrl: string, sponsor: KeyPairSigner, budget: SpendBudget, o: X402Options, log: (f: Record<string, unknown>, m: string) => void) {
  const facilitator = new x402Facilitator();
  // Registered directly rather than through `registerExactSvmScheme`, so the library's own checks hold
  // the same compute limits; only version 2 on the deployment's network is settled.
  const scheme = new ExactSvmScheme(toFacilitatorSvmSigner(sponsor, { defaultRpcUrl: rpcUrl }), undefined, {
    transactionVersions: [0],
    maxComputeUnits: X402_MAX_COMPUTE_UNITS,
    maxPriorityFeeMicroLamports: Number(o.maxMicroLamportsPerCu),
  });
  facilitator.register(o.network as never, scheme);
  const minute = new Window(60_000);
  const stats = { verified: 0, settled: 0, refused: 0 };
  const app = new Hono();
  app.get("/supported", (c) => c.json(facilitator.getSupported()));
  const handle = (settle: boolean) => async (c: Context) => {
    const body = (await c.req.json().catch(() => null)) as { paymentPayload?: unknown; paymentRequirements?: Requirements } | null;
    const refuse = (reason: string, status: 400 | 402 | 429 | 503 = 400) => {
      stats.refused++;
      return c.json({ isValid: false, success: false, invalidReason: reason, errorReason: reason }, status);
    };
    const reason = allowedRequirements(body?.paymentRequirements, o) ?? (body?.paymentPayload ? null : "missing payment payload");
    if (reason) return refuse(reason);
    const cost = paymentCost(body?.paymentPayload, o);
    if ("reason" in cost) {
      log({ reason: cost.reason }, "x402 payment refused");
      return refuse(cost.reason);
    }
    if (settle) {
      let hold: Hold;
      try {
        hold = budget.reserve(cost.lamports);
      } catch (e) {
        if (e instanceof SponsorError) return refuse(e.message, e.status);
        throw e;
      }
      // Verified before it counts (a simulation, which costs the sponsor nothing), so payments that would
      // fail never take the minute's settlements from real ones.
      let v: { isValid?: boolean; invalidReason?: string };
      try {
        v = (await facilitator.verify(body?.paymentPayload as never, body?.paymentRequirements as never)) as { isValid?: boolean; invalidReason?: string };
      } catch (e) {
        hold.release();
        log({ error: redact(String((e as Error)?.message ?? e)).slice(0, 500) }, "x402 verify failed");
        return c.json({ success: false, errorReason: "could not verify the payment; try again shortly", transaction: "", network: o.network }, 503);
      }
      if (!v.isValid) {
        hold.release();
        stats.refused++;
        log({ verify: v }, "x402 settlement refused before settling");
        return c.json({ success: false, errorReason: v.invalidReason ?? "the payment does not verify", transaction: "", network: o.network });
      }
      if (minute.sum("settle") >= o.perMinute) {
        hold.release();
        return c.json({ success: false, errorReason: "the facilitator is busy; try again shortly" }, 429);
      }
      minute.add("settle");
      let r: Awaited<ReturnType<typeof facilitator.settle>>;
      try {
        r = await facilitator.settle(body?.paymentPayload as never, body?.paymentRequirements as never);
      } catch (e) {
        // Whether it reached the chain is unknown, so its worst case stays booked.
        hold.commit(cost.lamports);
        log({ error: redact(String((e as Error)?.message ?? e)).slice(0, 500) }, "x402 settle failed");
        return c.json({ success: false, errorReason: "could not settle", transaction: "", network: o.network }, 503);
      }
      // A failure with no transaction was never broadcast; anything else may have paid its fee.
      if (!r.success && !r.transaction) hold.release();
      else hold.commit(cost.lamports);
      if (r.success) stats.settled++;
      log({ settle: r, lamports: cost.lamports }, "x402 settle");
      return c.json(r);
    }
    stats.verified++;
    const v = await facilitator.verify(body?.paymentPayload as never, body?.paymentRequirements as never);
    if (!(v as { isValid?: boolean }).isValid) log({ verify: v }, "x402 payment refused");
    return c.json(v);
  };
  app.post("/verify", handle(false));
  app.post("/settle", handle(true));
  return { app, stats };
}
