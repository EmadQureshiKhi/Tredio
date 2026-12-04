// Token accounts opened on the sponsor's rent. A withdrawal's destination token account may be opened
// by the sponsor in the same transaction, and its owner can close it and keep that rent; withdrawing to
// it again would then have the sponsor pay again, over and over. So the sponsor opens a given token
// account at most once for each trading account, ever: before it sends a transaction that opens one, it
// claims that pair in the API's database (`sponsored_token_accounts`), so the claim outlives a restart
// and holds across every process of the sponsor. Keyed by the account, so nobody can use up another
// account's opening (a claim is made once the simulation passes, and a transaction can still fail on
// chain after that). A pair already claimed is refused, and the app's wallet-pays fallback takes over
// (a wallet owner pays the rent itself); the app leaves the opening out when the destination already
// exists, so withdrawing again to a token account that is still there needs no claim at all.
import { type Address, getBase64Decoder, type KeyPairSigner, signBytes } from "@solana/kit";

/** One token account a sponsored transaction opens: the address, the wallet that owns it, and the Tredio account whose withdrawal names it. */
export interface TokenAccountClaim {
  tokenAccount: Address;
  owner: Address;
  account: Address;
}

export interface TokenAccountLedger {
  /** Claims `c.tokenAccount` for `c.account`'s withdrawals on the sponsor's rent: true the first time ever, false once that pair was claimed. Throws when it cannot tell. */
  claim(c: TokenAccountClaim): Promise<boolean>;
}

/**
 * What the sponsor signs for a claim (the API checks it against the deployment's sponsor and spends
 * each signature once; the nonce keeps two claims made in one second apart). Kept byte for byte with
 * backend/src/api/sponsored-token-accounts.ts.
 */
export const tokenAccountClaimMessage = (c: TokenAccountClaim & { cluster: string; at: number; nonce: string }) =>
  `Tredio sponsor opens a token account\n${c.cluster}\n${c.tokenAccount}\n${c.owner}\n${c.account}\n${c.at}\n${c.nonce}`;

const TIMEOUT_MS = 3_000;

/** The ledger in the API's database: `POST /v1/sponsor/token-accounts`, signed by the sponsor's key. */
export class ApiTokenAccounts implements TokenAccountLedger {
  constructor(
    private readonly apiUrl: string,
    private readonly cluster: string,
    private readonly signer: KeyPairSigner,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async claim(c: TokenAccountClaim): Promise<boolean> {
    const at = Math.floor(this.now() / 1000);
    const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const message = new TextEncoder().encode(tokenAccountClaimMessage({ ...c, cluster: this.cluster, at, nonce }));
    const signature = getBase64Decoder().decode(await signBytes(this.signer.keyPair.privateKey, message));
    const r = await this.fetchImpl(`${this.apiUrl}/v1/sponsor/token-accounts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tokenAccount: c.tokenAccount, owner: c.owner, account: c.account, at, nonce, signature }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await r.json().catch(() => null)) as { first?: unknown; error?: unknown } | null;
    if (!r.ok || typeof body?.first !== "boolean") throw new Error(`the API answered ${r.status}${typeof body?.error === "string" ? `: ${body.error.slice(0, 120)}` : ""}`);
    return body.first;
  }
}

/** A ledger in memory, for tests and a stack run without the API (it forgets on restart, so the service never uses it). */
export class MemoryTokenAccounts implements TokenAccountLedger {
  readonly claimed = new Map<string, TokenAccountClaim>();
  async claim(c: TokenAccountClaim): Promise<boolean> {
    const key = `${c.account}:${c.tokenAccount}`;
    if (this.claimed.has(key)) return false;
    this.claimed.set(key, c);
    return true;
  }
}
