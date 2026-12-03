import { SPONSOR_URL } from "@/lib/config";

/**
 * The sponsor (apps/relayer): `POST /v1/sponsor { transaction }` with a base64 wire transaction
 * whose fee payer is the sponsor and whose other signers already signed. It co-signs only Tredio's
 * own instructions, after a simulation succeeds, within per-key and overall budgets.
 */

export class SponsorError extends Error {
  constructor(
    message: string,
    /** HTTP status; 0 when the sponsor could not be reached. */
    readonly status: number,
    /** The simulation's last logs when it refused a failing transaction. */
    readonly logs: string[] = [],
  ) {
    super(message);
    this.name = "SponsorError";
  }
  /** The transaction itself would fail (the sponsor simulated it). */
  get simulation(): boolean {
    return this.status === 400 && /^the transaction fails/.test(this.message);
  }
  /** The sponsor never pays for this transaction: it carries a program or lookup table outside its policy (an SPL Memo, say). */
  get notSponsored(): boolean {
    return this.status === 400 && /is not sponsored$/.test(this.message);
  }
  /** The sponsor cannot pay right now: unreachable, over budget or out of SOL. */
  get unavailable(): boolean {
    return this.status === 0 || this.status === 429 || this.status === 503;
  }
}

export async function sponsorTransaction(transaction: string): Promise<{ signature: string }> {
  let res: Response;
  try {
    res = await fetch(`${SPONSOR_URL}/v1/sponsor`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction }) });
  } catch {
    throw new SponsorError("Tredio's sponsor could not be reached.", 0);
  }
  const body = (await res.json().catch(() => null)) as { signature?: string; error?: string; logs?: string[] } | null;
  if (!res.ok || !body?.signature) throw new SponsorError(body?.error ?? `The sponsor answered ${res.status}.`, res.status || 503, body?.logs ?? []);
  return { signature: body.signature };
}

/** What the sponsor pays for an account (the SDK's allowance) and what it used: in the last hour and day, and SOL today. */
export interface SponsorUsage {
  limits: { perHour: number; perDay: number; lamportsPerDay: number };
  account: string | null;
  standing: { activeDays: number; volumeUsdc: number; closedTrades: number; ageDays: number; label: 0 | 1 | 2 } | null;
  lastHour: number;
  lastDay: number;
  lamportsLastDay: number;
}

/** The sponsor's allowance and use for the account a key acts for (the key's own while the indexer has not seen it). */
export async function sponsorUsage(signer: string): Promise<SponsorUsage> {
  const res = await fetch(`${SPONSOR_URL}/v1/sponsor/usage/${signer}`);
  const body = (await res.json().catch(() => null)) as (SponsorUsage & { error?: string }) | null;
  if (!res.ok || !body?.limits) throw new SponsorError(body?.error ?? `The sponsor answered ${res.status}.`, res.status || 503);
  return body;
}
