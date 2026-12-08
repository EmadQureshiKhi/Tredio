// A persona's side of Tredio's API, signed as the app signs: the wallet signs in (the owner holds
// every scope; the persona's trading session holds only some, see @tredio/sdk `apiScopes`) and
// approves what outlives a session (links, follows, enabled rules); the caller identity, a key of
// its own, signs calls, posts, the profile, the link and paid signals. The messages are the API's
// (backend/src/social/routes.ts, @tredio/autopilot signals), checked in test/social.test.ts.
import { createHash } from "node:crypto";
import { type Address, type KeyPairSigner, signBytes } from "@solana/kit";
import { approvalMessage, type Cluster, type OwnerApprovalAction, type OwnerApprovalRequest, ownerApprovalDigest } from "@tredio/sdk";

export const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

export const signInMessage = (account: string, signer: string, issuedAt: number) => `Tredio sign-in\ndomain: tredio.bid\naccount: ${account}\nkey: ${signer}\nissued: ${issuedAt}`;
export const callMessage = (c: { identifier: string; direction: string; horizonSec: number; note: string; issuedAt: number }) =>
  `Tredio call\ntrend: ${c.identifier}\ndirection: ${c.direction}\nhorizon: ${c.horizonSec}\nnote: ${sha256Hex(c.note)}\nissued: ${c.issuedAt}`;
export const postMessage = (p: { identifier: string; body: string; replyTo: number | null; callId: number | null; issuedAt: number }) =>
  `Tredio post\ntrend: ${p.identifier}\nreply: ${p.replyTo ?? "none"}\ncall: ${p.callId ?? "none"}\nbody: ${sha256Hex(p.body)}\nissued: ${p.issuedAt}`;
export const profileMessage = (p: { handle: string; bio: string; issuedAt: number }) => `Tredio profile\nhandle: ${p.handle}\nbio: ${sha256Hex(p.bio)}\nissued: ${p.issuedAt}`;
export const linkMessage = (identity: string, account: string, issuedAt: number) => `Tredio link\nidentity: ${identity}\naccount: ${account}\nissued: ${issuedAt}`;

/** An Ed25519 signature over the UTF-8 text, base64 (the API takes base64 or base58). */
export async function signText(signer: KeyPairSigner, text: string): Promise<string> {
  return Buffer.from(await signBytes(signer.keyPair.privateKey, new TextEncoder().encode(text))).toString("base64");
}

/** An answer the API refused: its status and error, for logs and /health. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: unknown,
  ) {
    const error = body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : JSON.stringify(body).slice(0, 200);
    super(`${path}: ${status} ${error}`);
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class Api {
  constructor(
    readonly base: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  /** The answer's status and body; a network failure throws. */
  async raw<T>(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: T }> {
    const res = await this.fetchImpl(`${this.base.replace(/\/+$/, "")}/v1${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
  }

  /** The body of a 2xx answer; any other throws an ApiError. */
  async call<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
    const r = await this.raw<T>(method, path, body, token);
    if (r.status >= 300) throw new ApiError(r.status, path, r.body);
    return r.body;
  }
}

/** One persona's keys against the API: its wallet (the account's owner) and its caller identity. */
export class PersonaApi {
  private token: { value: string; until: number } | null = null;

  constructor(
    readonly api: Api,
    readonly wallet: KeyPairSigner,
    readonly account: Address,
    readonly identity: KeyPairSigner,
    private readonly nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  get caller(): Address {
    return this.identity.address;
  }

  /** A bearer token from the wallet's sign-in, kept until ten minutes before it ends. */
  async signedIn(): Promise<string> {
    const now = this.nowSec();
    if (this.token && this.token.until > now + 600) return this.token.value;
    const issuedAt = now;
    const signature = await signText(this.wallet, signInMessage(this.account, this.wallet.address, issuedAt));
    const r = await this.api.call<{ token: string; expiresAt: number }>("POST", "/auth/session", { account: this.account, signer: this.wallet.address, issuedAt, signature });
    this.token = { value: r.token, until: r.expiresAt };
    return r.token;
  }

  /** Forgets the token (after a 401), so the next request signs in again. */
  signOut(): void {
    this.token = null;
  }

  /** A signed-in request; a 401 signs in again once. */
  async authed<T>(method: string, path: string, body?: unknown): Promise<T> {
    const first = await this.api.raw<T>(method, path, body, await this.signedIn());
    if (first.status === 401) {
      this.signOut();
      return this.api.call<T>(method, path, body, await this.signedIn());
    }
    if (first.status >= 300) throw new ApiError(first.status, path, first.body);
    return first.body;
  }

  /** The owner's approval of `request`: a nonce from the API, signed by the wallet. */
  async approve(action: OwnerApprovalAction, request: OwnerApprovalRequest): Promise<{ kind: "wallet"; nonce: string; signature: string }> {
    const c = await this.authed<{ nonce: string; expiresAt: number; cluster: Cluster }>("POST", "/owner-approvals", { action });
    const digest = ownerApprovalDigest({ cluster: c.cluster, account: this.account, request, nonce: c.nonce, expiresAt: c.expiresAt });
    return { kind: "wallet", nonce: c.nonce, signature: await signText(this.wallet, approvalMessage(digest)) };
  }

  /** `message(issuedAt)` signed by the caller identity, stamped now. */
  async asCaller(message: (issuedAt: number) => string | Promise<string>): Promise<{ caller: Address; issuedAt: number; signature: string }> {
    const issuedAt = this.nowSec();
    return { caller: this.caller, issuedAt, signature: await signText(this.identity, await message(issuedAt)) };
  }
}
