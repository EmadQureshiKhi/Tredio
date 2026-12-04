import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { adminMessage, randomNonce } from "../../src/lib/auth/message";
import { type AdminKey, base58, signMessage } from "./wallet";
import type { Candidate, CandidateStatus, ContentKind, ContentPage, DecisionRequest, Health, ModeratedCall, ModeratedPost, ModeratedSignal, OracleLogView, RotationBoard, SystemReport, WaitlistPage } from "../../src/types/admin";

/** The real local backend the panel talks to. */
export const BACKEND_URL = (process.env.NEXT_PUBLIC_BACKEND_URL || "http://localhost:4000").replace(/\/+$/, "");

/**
 * Admin API access from the test process, signed with the same message builder the panel uses.
 * Tests use it to find fixtures, to check what the UI did, and to put rows back afterwards.
 */
export class AdminApi {
  private token: string | null = null;

  constructor(private readonly key: AdminKey) {}

  /** A fresh bearer token, as the panel gets one when the wallet signs in. */
  async freshSession(): Promise<{ token: string; account: string; expiresAt: number }> {
    const path = "/v1/admin/session";
    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomNonce();
    const signature = signMessage(this.key, await adminMessage("POST", path, ts, nonce, ""));
    const res = await fetch(`${BACKEND_URL}${path}`, {
      method: "POST",
      headers: { "x-tredio-account": this.key.address, "x-tredio-timestamp": String(ts), "x-tredio-nonce": nonce, "x-tredio-signature": signature },
    });
    if (!res.ok) throw new Error(`admin session failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { token: string; account: string; expiresAt: number };
  }

  private async session(): Promise<string> {
    this.token ??= (await this.freshSession()).token;
    return this.token;
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown, okStatus = (s: number) => s >= 200 && s < 300): Promise<T> {
    const res = await fetch(`${BACKEND_URL}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.session()}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!okStatus(res.status)) throw new Error(`${method} ${path} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  /** The full report from /v1/admin/health (503 still carries it). */
  health(): Promise<Health> {
    return this.call<Health>("GET", "/v1/admin/health", undefined, (s) => s === 200 || s === 503);
  }

  /** The oracle's newest reports and listings (/v1/admin/oracle). */
  oracle(): Promise<OracleLogView> {
    return this.call<OracleLogView>("GET", "/v1/admin/oracle");
  }

  /** Links a trend to a Phoenix market, to none (null), or back to its ticker's match ("auto"). */
  setMarket(identifier: string, symbol: string | null): Promise<{ symbol: string | null; linkedBy: string | null }> {
    return this.call("POST", "/v1/admin/trends/market", { identifier, symbol });
  }

  /** The live board (/v1/admin/rotation). */
  board(): Promise<RotationBoard> {
    return this.call<RotationBoard>("GET", "/v1/admin/rotation");
  }

  /** Calls off the running rotation. */
  cancelRotation(): Promise<{ cancelled: string }> {
    return this.call("POST", "/v1/admin/rotation/cancel");
  }

  /** The system report from /v1/admin/system (it spends no LunarCrush calls). */
  system(): Promise<SystemReport> {
    return this.call<SystemReport>("GET", "/v1/admin/system");
  }

  candidates(status: CandidateStatus | null): Promise<Candidate[]> {
    return this.call<{ candidates: Candidate[] }>("GET", `/v1/admin/candidates${status ? `?status=${status}` : ""}`).then((r) => r.candidates);
  }

  async candidate(id: number): Promise<Candidate> {
    const row = (await this.candidates(null)).find((c) => c.id === id);
    if (!row) throw new Error(`candidate ${id} not found`);
    return row;
  }

  decide(id: number, body: DecisionRequest): Promise<Candidate> {
    return this.call<{ candidate: Candidate }>("POST", `/v1/admin/candidates/${id}/decision`, body).then((r) => r.candidate);
  }

  /** Waitlist signups whose email or account contains `q`. */
  waitlist(q: string): Promise<WaitlistPage> {
    return this.call<WaitlistPage>("GET", `/v1/admin/waitlist?q=${encodeURIComponent(q)}`);
  }

  /** Erases signups by id: a test removes only the rows it made. */
  deleteWaitlist(ids: number[]): Promise<number> {
    return this.call<{ deleted: number }>("POST", "/v1/admin/waitlist/delete", { ids }).then((r) => r.deleted);
  }

  /** A caller's newest posts or calls, visible and hidden; `caller` is an identity or a handle. */
  content(kind: ContentKind, caller: string): Promise<ContentPage<ModeratedPost | ModeratedCall | ModeratedSignal>> {
    return this.call("GET", `/v1/admin/social/${kind}?caller=${encodeURIComponent(caller)}`);
  }

  /** Hides a call or post from the public views, or restores it. */
  moderate(kind: ContentKind, id: number, action: "hide" | "restore", reason: string): Promise<{ id: number; hiddenAt: string | null }> {
    return this.call("POST", `/v1/admin/social/${kind}/${id}/${action}`, { reason });
  }

  /** Puts a candidate's status and editable fields back to a snapshot taken before a test. */
  restore(snapshot: Candidate): Promise<Candidate> {
    if (snapshot.status !== "approved" && snapshot.status !== "rejected") throw new Error(`cannot restore a ${snapshot.status} candidate through the API`);
    return this.decide(snapshot.id, {
      decision: snapshot.status === "approved" ? "approve" : "reject",
      identifier: snapshot.identifier,
      displayName: snapshot.displayName,
      keywords: snapshot.keywords,
      article: snapshot.article,
      ...(snapshot.summary !== null ? { summary: snapshot.summary } : {}),
    });
  }
}

/** Signs a session token out on the backend. */
export async function revokeToken(token: string): Promise<void> {
  await fetch(`${BACKEND_URL}/v1/admin/session/revoke`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
}

/** What the backend answers for a bearer token, e.g. after the panel signed out. */
export async function tokenStatus(token: string): Promise<{ status: number; error?: string }> {
  const res = await fetch(`${BACKEND_URL}/v1/admin/candidates?status=live`, { headers: { authorization: `Bearer ${token}` } });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return { status: res.status, error: body.error };
}

/** Base identifiers of every trend on chain, live or not. */
export async function liveIdentifiers(): Promise<Set<string>> {
  const res = await fetch(`${BACKEND_URL}/v1/trends?all=1`);
  const body = (await res.json()) as { trends: Array<{ identifier: string }> };
  return new Set(body.trends.map((t) => t.identifier.replace(/\.([2-9])$/, "")));
}

/** Joins the waitlist as the website does, from the test process. */
export async function joinWaitlist(email: string): Promise<void> {
  const res = await fetch(`${BACKEND_URL}/v1/waitlist`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, source: "landing", consent: true }) });
  if (!res.ok) throw new Error(`joining the waitlist failed: ${res.status} ${await res.text()}`);
}

/** Live trends (active or cooling) as the app lists them. */
export async function liveTrends(): Promise<Array<{ identifier: string; index: number }>> {
  const res = await fetch(`${BACKEND_URL}/v1/trends`);
  if (!res.ok) throw new Error(`listing trends failed: ${res.status}`);
  return ((await res.json()) as { trends: Array<{ identifier: string; index: number }> }).trends;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * A caller identity of the test's own, signing as the app does (backend/src/social/routes.ts builds
 * the same messages): a fresh ed25519 key, so a run touches no one else's profile or record.
 */
export class TestCaller {
  private readonly seed = ed25519.utils.randomSecretKey();
  /** A caller identity is its Ed25519 key's base58 address. */
  readonly address = base58(ed25519.getPublicKey(this.seed));

  private sign(message: string): string {
    return Buffer.from(ed25519.sign(new TextEncoder().encode(message), this.seed)).toString("base64");
  }

  private async send<T>(method: "POST" | "PUT", path: string, body: object): Promise<T> {
    const res = await fetch(`${BACKEND_URL}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  async profile(handle: string, bio = ""): Promise<void> {
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = this.sign(`Tredio profile\nhandle: ${handle}\nbio: ${sha256(bio)}\nissued: ${issuedAt}`);
    await this.send("PUT", "/v1/callers/me", { caller: this.address, handle, bio, issuedAt, signature });
  }

  async post(identifier: string, body: string): Promise<number> {
    const issuedAt = Math.floor(Date.now() / 1000);
    const signature = this.sign(`Tredio post\ntrend: ${identifier}\nreply: none\ncall: none\nbody: ${sha256(body)}\nissued: ${issuedAt}`);
    return (await this.send<{ post: { id: number } }>("POST", "/v1/posts", { caller: this.address, identifier, body, replyTo: null, callId: null, issuedAt, signature })).post.id;
  }

  async call(identifier: string, direction: "up" | "down", note: string): Promise<number> {
    const issuedAt = Math.floor(Date.now() / 1000);
    const horizonSec = 86_400;
    const signature = this.sign(`Tredio call\ntrend: ${identifier}\ndirection: ${direction}\nhorizon: ${horizonSec}\nnote: ${sha256(note)}\nissued: ${issuedAt}`);
    return (await this.send<{ call: { id: number } }>("POST", "/v1/calls", { caller: this.address, identifier, direction, horizonSec, note, issuedAt, signature })).call.id;
  }
}

/** What the public sees: a trend's thread, and one call by its id (share pages read it). */
export async function threadOf(identifier: string): Promise<{ posts: Array<{ id: string }>; calls: Array<{ id: string }> }> {
  const res = await fetch(`${BACKEND_URL}/v1/trends/${encodeURIComponent(identifier)}/thread`);
  if (!res.ok) throw new Error(`reading the thread failed: ${res.status}`);
  return (await res.json()) as { posts: Array<{ id: string }>; calls: Array<{ id: string }> };
}

export async function publicCallStatus(id: number): Promise<number> {
  return (await fetch(`${BACKEND_URL}/v1/calls/${id}`)).status;
}

export async function publicCaller(address: string): Promise<{ handle: string | null; bio: string | null } | null> {
  const res = await fetch(`${BACKEND_URL}/v1/callers/${address}?optional=1`);
  return ((await res.json()) as { caller: { handle: string | null; bio: string | null } | null }).caller;
}
