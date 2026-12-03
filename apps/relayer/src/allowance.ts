// What the sponsor pays for each account: an allowance that starts small and grows with real use
// (the SDK's standing.ts). The API knows which account a key acts for (its wallet's account, or the
// account holding it as a live session) and what that account has done; the sponsor asks it once a
// minute per key and counts every key of one account against one allowance, so granting fresh
// session keys does not add fresh allowances.
import { type Allowance, allowanceOf, NO_STANDING, type Standing } from "@tredio/sdk";

export interface Allowed {
  /** What the sponsor's counters are kept under: the account, or the key while no account is known. */
  bucket: string;
  account: string | null;
  standing: Standing;
  allowance: Allowance;
  /** api: just read; cached: the last answer, while the API does not answer; default: a new account's, with nothing known. */
  source: "api" | "cached" | "default";
}

export interface AllowanceSource {
  of(signer: string): Promise<Allowed>;
}

/** Fresh for a minute; the last answer stands for an hour while the API does not answer; with none, a new account's allowance, asked again in 15 s. */
export const ALLOWANCE_TTL_MS = 60_000;
export const ALLOWANCE_STALE_MS = 3_600_000;
const RETRY_MS = 15_000;
const TIMEOUT_MS = 1_500;
const MAX_KEYS = 20_000;

const isStanding = (s: unknown): s is Standing => {
  const x = s as Record<string, unknown> | null;
  return !!x && ["activeDays", "volumeUsdc", "closedTrades", "ageDays"].every((k) => typeof x[k] === "number" && Number.isFinite(x[k])) && [0, 1, 2].includes(x.label as number);
};

export class ApiAllowances implements AllowanceSource {
  private cache = new Map<string, { at: number; value: Allowed }>();
  private inflight = new Map<string, Promise<Allowed>>();

  constructor(
    private readonly apiUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly log?: (fields: Record<string, unknown>, msg: string) => void,
  ) {}

  of(signer: string): Promise<Allowed> {
    const hit = this.cache.get(signer);
    if (hit && this.now() - hit.at < ALLOWANCE_TTL_MS) return Promise.resolve(hit.value);
    let p = this.inflight.get(signer);
    if (!p) {
      p = this.read(signer, hit).finally(() => this.inflight.delete(signer));
      this.inflight.set(signer, p);
    }
    return p;
  }

  private async read(signer: string, hit: { at: number; value: Allowed } | undefined): Promise<Allowed> {
    try {
      const r = await this.fetchImpl(`${this.apiUrl}/v1/sponsor/allowance/${signer}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!r.ok) throw new Error(`the API answered ${r.status}`);
      const b = (await r.json()) as { account?: unknown; standing?: unknown };
      if (!isStanding(b.standing) || (b.account !== null && typeof b.account !== "string")) throw new Error("the API's allowance answer is malformed");
      const account = b.account as string | null;
      const value: Allowed = { bucket: account ? `acct:${account}` : `key:${signer}`, account, standing: b.standing, allowance: allowanceOf(b.standing), source: "api" };
      this.keep(signer, this.now(), value);
      return value;
    } catch (e) {
      if (hit && this.now() - hit.at < ALLOWANCE_STALE_MS) return { ...hit.value, source: "cached" };
      this.log?.({ signer, error: String((e as Error)?.message ?? e).slice(0, 200) }, "allowance: the API did not answer; a new account's allowance applies");
      const value: Allowed = { bucket: `key:${signer}`, account: null, standing: NO_STANDING, allowance: allowanceOf(NO_STANDING), source: "default" };
      this.keep(signer, this.now() - ALLOWANCE_TTL_MS + RETRY_MS, value);
      return value;
    }
  }

  private keep(signer: string, at: number, value: Allowed) {
    if (this.cache.size >= MAX_KEYS) {
      const t = this.now();
      for (const [k, v] of this.cache) if (t - v.at >= ALLOWANCE_STALE_MS) this.cache.delete(k);
      if (this.cache.size >= MAX_KEYS) this.cache.delete(this.cache.keys().next().value!);
    }
    this.cache.set(signer, { at, value });
  }
}
