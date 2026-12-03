// What the sponsor pays for each account: an allowance that starts small and grows with real use
// (the SDK's standing.ts). The sponsor places a transaction's account on chain itself (sponsor.ts
// `actingFor`) and asks the API what that account has done (`ofAccount`, once a minute per account),
// so every key of one account counts against one allowance and granting fresh session keys adds none.
// `of` places a key through the API's indexer instead, for the usage view (a key it cannot place yet
// gets a smaller allowance of its own there, asked about again after 10 seconds).
import { type Allowance, allowanceOf, NO_STANDING, type Standing, UNKNOWN_KEY_ALLOWANCE } from "@tredio/sdk";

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
  /** The allowance of the account a key acts for, as the API places the key (the usage view). */
  of(signer: string): Promise<Allowed>;
  /** The allowance of an account the sponsor has already placed on chain (sponsor.ts `actingFor`). */
  ofAccount(account: string): Promise<Allowed>;
}

/** Fresh for a minute; the last answer stands for an hour while the API does not answer; with none, a new account's allowance, asked again in 15 s. */
export const ALLOWANCE_TTL_MS = 60_000;
export const ALLOWANCE_STALE_MS = 3_600_000;
const RETRY_MS = 15_000;
/** A key with no account is asked about again after this long. */
const UNKNOWN_RETRY_MS = 10_000;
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

  ofAccount(account: string): Promise<Allowed> {
    const key = `acct:${account}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ALLOWANCE_TTL_MS) return Promise.resolve(hit.value);
    let p = this.inflight.get(key);
    if (!p) {
      p = this.readAccount(account, hit).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private async readAccount(account: string, hit: { at: number; value: Allowed } | undefined): Promise<Allowed> {
    const key = `acct:${account}`;
    try {
      const r = await this.fetchImpl(`${this.apiUrl}/v1/sponsor/standing/${account}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!r.ok) throw new Error(`the API answered ${r.status}`);
      const b = (await r.json()) as { standing?: unknown };
      if (!isStanding(b.standing)) throw new Error("the API's standing answer is malformed");
      const value: Allowed = { bucket: key, account, standing: b.standing, allowance: allowanceOf(b.standing), source: "api" };
      this.keep(key, this.now(), value);
      return value;
    } catch (e) {
      if (hit && this.now() - hit.at < ALLOWANCE_STALE_MS) return { ...hit.value, source: "cached" };
      this.log?.({ account, error: String((e as Error)?.message ?? e).slice(0, 200) }, "allowance: the API did not answer; a new account's allowance applies");
      // The account is real (read on chain), so a new account's allowance, asked again in 15 s.
      const value: Allowed = { bucket: key, account, standing: NO_STANDING, allowance: allowanceOf(NO_STANDING), source: "default" };
      this.keep(key, this.now() - ALLOWANCE_TTL_MS + RETRY_MS, value);
      return value;
    }
  }

  private async read(signer: string, hit: { at: number; value: Allowed } | undefined): Promise<Allowed> {
    try {
      const r = await this.fetchImpl(`${this.apiUrl}/v1/sponsor/allowance/${signer}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!r.ok) throw new Error(`the API answered ${r.status}`);
      const b = (await r.json()) as { account?: unknown; standing?: unknown };
      if (!isStanding(b.standing) || (b.account !== null && typeof b.account !== "string")) throw new Error("the API's allowance answer is malformed");
      const account = b.account as string | null;
      if (!account) {
        // A key with no account yet (a sign-up, or a session the indexer has not seen): the smaller
        // allowance under the key, asked again soon so a new session joins its account's allowance.
        const value: Allowed = { bucket: `key:${signer}`, account: null, standing: NO_STANDING, allowance: UNKNOWN_KEY_ALLOWANCE, source: "api" };
        this.keep(signer, this.now() - ALLOWANCE_TTL_MS + UNKNOWN_RETRY_MS, value);
        return value;
      }
      const value: Allowed = { bucket: `acct:${account}`, account, standing: b.standing, allowance: allowanceOf(b.standing), source: "api" };
      this.keep(signer, this.now(), value);
      return value;
    } catch (e) {
      if (hit && this.now() - hit.at < ALLOWANCE_STALE_MS) return { ...hit.value, source: "cached" };
      this.log?.({ signer, error: String((e as Error)?.message ?? e).slice(0, 200) }, "allowance: the API did not answer; a new account's allowance applies");
      // Nothing known: a new account's allowance, so an outage never stops people who just signed up.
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
