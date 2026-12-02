/**
 * Paying for a Tredio x402 route (the "exact" scheme on Solana, in USDC): the payer signs a USDC
 * transfer and Tredio's facilitator pays the fee, so the payer needs no SOL. The client accepts
 * only the deployment's USDC mint on this cluster and never more than the configured maximum per
 * payment; the server's price is read from the unpaid 402 answer and refused when above it.
 */
import type { KeyPairSigner } from "@solana/kit";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { toClientSvmSigner } from "@x402/svm";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { usdc } from "./units";

export const X402_NETWORK = { devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", mainnet: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" } as const;

export interface X402Deps {
  payer: KeyPairSigner;
  /** Most USDC (units) paid per call. */
  maxAmount: bigint;
  rpcUrl: string;
}

interface Accept {
  scheme?: string;
  network?: string;
  asset?: string;
  amount?: string;
  maxAmountRequired?: string;
  payTo?: string;
}

/** The payment options of an unpaid 402 answer (v2 carries them in the PAYMENT-REQUIRED header, v1 in the body). */
export async function acceptsOf(res: Response): Promise<Accept[]> {
  const header = res.headers.get("payment-required");
  const tryJson = (t: string) => {
    try {
      return JSON.parse(t) as { accepts?: Accept[] };
    } catch {
      return null;
    }
  };
  const fromHeader = header ? tryJson(Buffer.from(header, "base64").toString("utf8")) : null;
  const fromBody = tryJson(await res.text());
  return fromHeader?.accepts ?? fromBody?.accepts ?? [];
}

/** GETs `url`, paying if it answers 402 with an acceptable price. */
export async function payAndFetch(url: string, d: X402Deps, cluster: "devnet" | "mainnet", usdcMint: string, fetchImpl: typeof fetch = fetch) {
  const network = X402_NETWORK[cluster];
  const unpaid = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (unpaid.status !== 402) {
    const text = await unpaid.text();
    if (!unpaid.ok) throw new Error(`${url} answered ${unpaid.status}: ${text.slice(0, 300)}`);
    return { paid: false, priceUsdc: "0", status: unpaid.status, body: parse(text), settlement: null };
  }
  const accepts = await acceptsOf(unpaid);
  const ours = accepts.find((a) => a.scheme === "exact" && a.network === network && a.asset === usdcMint);
  if (!ours) throw new Error(`the route asks for no payment this server makes (it pays only USDC ${usdcMint} on ${network} with the exact scheme)`);
  const price = BigInt(ours.amount ?? ours.maxAmountRequired ?? "0");
  if (price > d.maxAmount) throw new Error(`the route asks ${usdc(price)} USDC, above TREDIO_X402_MAX_USDC (${usdc(d.maxAmount)})`);
  const client = x402Client.fromConfig({
    schemes: [{ network, client: new ExactSvmScheme(toClientSvmSigner(d.payer as never) as never, { rpcUrl: d.rpcUrl } as never) }],
    // The test USDC is not a default asset: allowed explicitly, with the per-payment cap.
    spendControls: { allowedAssets: [{ network, asset: usdcMint, maxAmountPerPayment: d.maxAmount.toString() }] },
  } as never);
  const res = await wrapFetchWithPayment(fetchImpl, client)(url, { headers: { accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`the paid request answered ${res.status}: ${text.slice(0, 300)}`);
  const receipt = res.headers.get("payment-response") ?? res.headers.get("x-payment-response");
  const settlement = receipt ? parse(Buffer.from(receipt, "base64").toString("utf8")) : null;
  return { paid: true, priceUsdc: usdc(price), payTo: ours.payTo ?? null, status: res.status, body: parse(text), settlement };
}

function parse(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}
