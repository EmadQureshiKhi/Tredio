// Owner approvals for API actions that keep acting after the session that asked for them ends:
// following a leader (and resuming a follow), enabling an Autopilot rule, and linking a caller
// identity. The backend accepts them only with a fresh signature by the account's owner: its
// wallet (a signed message) or its passkey (a WebAuthn assertion), so a stolen session key cannot
// make them. The owner signs SHA-256 of the canonical JSON of the approval (action, account,
// cluster, parameters, a single-use nonce the backend issued and its expiry) with a domain tag of
// its own, so an approval never passes for an on-chain owner request, and the reverse.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export const OWNER_ACTIONS = ["follow", "enable-rule", "link-identity"] as const;
export type OwnerApprovalAction = (typeof OWNER_ACTIONS)[number];
import type { Cluster } from "./rpc";

export interface OwnerApprovalRequest {
  action: OwnerApprovalAction;
  params: unknown;
}

export interface OwnerChallenge {
  nonce: string;
  expiresAt: number;
  cluster: Cluster;
}

/** A wallet owner's approval: a signature (base64) over `approvalMessage(digest)`. */
export interface WalletApproval {
  kind: "wallet";
  nonce: string;
  signature: string;
}

/** A passkey owner's approval: the assertion with `digest` as its challenge (signature r || s hex). */
export interface PasskeyApproval {
  kind: "passkey";
  nonce: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
}

export type OwnerApproval = WalletApproval | PasskeyApproval;

export const ownerRequests = {
  follow: (leader: string, settings: unknown): OwnerApprovalRequest => ({ action: "follow", params: { leader, settings } }),
  resumeFollow: (followId: number): OwnerApprovalRequest => ({ action: "follow", params: { follow: followId, status: "active" } }),
  enableRule: (ruleId: number, ruleHash: string): OwnerApprovalRequest => ({ action: "enable-rule", params: { rule: ruleId, ruleHash: ruleHash.toLowerCase() } }),
  linkIdentity: (identity: string): OwnerApprovalRequest => ({ action: "link-identity", params: { identity } }),
};

/** JSON with object keys sorted at every level, so both ends hash the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalJson: numbers must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(",")}]`;
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  throw new Error(`canonicalJson: cannot encode a ${typeof value}`);
}

const DOMAIN = "tredio-api-approval:v1:";

export function ownerApprovalDigest(a: { cluster: Cluster; account: string; request: OwnerApprovalRequest; nonce: string; expiresAt: number }): Uint8Array {
  const text = DOMAIN + canonicalJson({ account: a.account, action: a.request.action, expiresAt: a.expiresAt, cluster: a.cluster, nonce: a.nonce, params: a.request.params });
  return sha256(new TextEncoder().encode(text));
}

/** What a wallet signs for an approval. */
export const approvalMessage = (digest: Uint8Array) => `Tredio approval\n${bytesToHex(digest)}`;


