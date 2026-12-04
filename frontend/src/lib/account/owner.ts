import { sha256 } from "@noble/hashes/sha2.js";
import { type Address, getAddressEncoder, type Instruction, type TransactionSigner } from "@solana/kit";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstructionAsync, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { inlineSignatureInstruction, ownerChallenge as sdkOwnerChallenge, passkeyInstruction, ticketMessage, tredio } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "@/lib/config";
import { base64Decode, concatBytes } from "@/lib/solana/encoding";
import { COMMITMENT, rpc } from "@/lib/solana/rpc";
import { FIRST_INSTRUCTION } from "@/lib/solana/tx";
import type { Assertion } from "./webauthn";

/**
 * Owner requests (programs/tredio/src/instructions/account.rs): granting and revoking sessions and
 * withdrawing USDC. A wallet owner signs `owner_call` itself; a passkey owner signs the request's
 * challenge, and `owner_call_passkey` carries the assertion right after a secp256r1 precompile
 * instruction that verifies it in place.
 */

export type OwnerAction = tredio.OwnerActionArgs;

/**
 * An owner request as the app asks for it: a withdrawal names only its amount here, and
 * `addressed` fills in the USDC token account it goes to before anyone signs, so a passkey's
 * signature covers the destination (the program refuses any other).
 */
export type OwnerRequest = Exclude<OwnerAction, { __kind: "Withdraw" }> | { __kind: "Withdraw"; amount: bigint };

export const ownerActions = {
  grant: (session: Address, expires: number, allowed: number, dailyCap: bigint): OwnerAction => ({ __kind: "GrantSession", fields: [{ session, expires: BigInt(expires), allowed, dailyCap }] }),
  revoke: (session: Address): OwnerAction => ({ __kind: "RevokeSession", session }),
  withdraw: (amount: bigint): OwnerRequest => ({ __kind: "Withdraw", amount }),
};

/** The deployment's USDC token account of `owner` (its associated token account). */
export async function usdcAccountOf(owner: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint: DEPLOYMENT.accounts.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}

/** The request as the program takes it: a withdrawal names `destinationOwner`'s USDC token account. */
export async function addressed(r: OwnerRequest | OwnerAction, destinationOwner: Address | null): Promise<OwnerAction> {
  if (r.__kind !== "Withdraw") return r;
  if (!destinationOwner) throw new Error("A withdrawal needs a destination wallet.");
  return { __kind: "Withdraw", amount: r.amount, destination: await usdcAccountOf(destinationOwner) };
}

/** The challenge a passkey signs for an owner request (see `ownerChallenge` in the SDK). */
export const ownerChallenge = (account: Address, nonce: bigint, action: OwnerAction): Uint8Array => sdkOwnerChallenge(account, nonce, action, DEPLOYMENT.programs.tredio);

/** Accounts a withdrawal needs: the destination token account the request names, and the token program. */
async function withdrawAccounts(action: OwnerAction, destinationOwner: Address | null) {
  if (action.__kind !== "Withdraw") return {};
  if (!destinationOwner) throw new Error("A withdrawal needs a destination wallet.");
  if ((await usdcAccountOf(destinationOwner)) !== action.destination) throw new Error("This withdrawal names another destination.");
  return { destination: action.destination, tokenProgram: TOKEN_PROGRAM_ADDRESS };
}

/** Whether an account lives at `address` now (a read that fails counts as no, so the opening is kept). */
async function exists(address: Address): Promise<boolean> {
  try {
    return (await rpc.getAccountInfo(address, { ...COMMITMENT, encoding: "base64", dataSlice: { offset: 0, length: 0 } }).send()).value !== null;
  } catch {
    return false;
  }
}

/**
 * The destination's USDC token account, opened by `payer` only when it is missing. The sponsor opens a
 * given token account on its rent once for each account (apps/relayer/src/token-accounts.ts), so a withdrawal to
 * one that exists leaves the opening out, and needs nothing from that once.
 */
export async function destinationAta(action: OwnerAction, payer: TransactionSigner, destinationOwner: Address | null, present: (a: Address) => Promise<boolean> = exists): Promise<Instruction[]> {
  if (action.__kind !== "Withdraw" || !destinationOwner) return [];
  if (await present(await usdcAccountOf(destinationOwner))) return [];
  return [await getCreateAssociatedTokenIdempotentInstructionAsync({ payer, owner: destinationOwner, mint: DEPLOYMENT.accounts.usdcMint })];
}

/** A wallet owner's request. `destination` is the wallet that receives a withdrawal. */
export async function walletOwnerCall(o: { account: Address; wallet: TransactionSigner; payer: TransactionSigner; action: OwnerAction; destination?: Address | null }): Promise<Instruction[]> {
  const extra = await withdrawAccounts(o.action, o.destination ?? o.wallet.address);
  return [...(await destinationAta(o.action, o.payer, o.destination ?? o.wallet.address)), await tredio.getOwnerCallInstructionAsync({ account: o.account, signer: o.wallet, action: o.action, ...extra })];
}

/**
 * A passkey owner's request: the precompile instruction and `owner_call_passkey`. `at` is the
 * position of the first returned instruction among the builder's instructions (the precompile
 * names the request's final index); `first` is where the builder's instructions start in the
 * transaction (after the compute budget, or 0 without one). `signer` is any key that signs the
 * transaction (the session key).
 */
export async function passkeyOwnerCall(o: { account: Address; passkey: Uint8Array; assertion: Assertion; signer: TransactionSigner; payer: TransactionSigner; action: OwnerAction; destination?: Address | null; at?: number; first?: number }): Promise<Instruction[]> {
  const ata = await destinationAta(o.action, o.payer, o.destination ?? null);
  const at = (o.at ?? 0) + ata.length;
  const auth = concatBytes(o.assertion.authenticatorData, sha256(o.assertion.clientDataJson));
  const call = await tredio.getOwnerCallPasskeyInstructionAsync({ account: o.account, signer: o.signer, auth, clientJson: o.assertion.clientDataJson, action: o.action, ...(await withdrawAccounts(o.action, o.destination ?? null)) });
  const verify = passkeyInstruction(o.passkey, o.assertion.signature, (o.first ?? FIRST_INSTRUCTION) + at + 1, auth.length);
  return [...ata, verify, call];
}

/** An activation ticket from the API (backend/src/activation/tickets.ts). */
export interface ActivationTicket {
  account: string;
  ownerSeed: string;
  expiresAt: number;
  signature: string;
  signer: string;
}

/** The Ed25519 instruction that carries a ticket; it must sit right before the account's opening. */
export function ticketInstruction(t: ActivationTicket, ownerSeed: Uint8Array): Instruction {
  const message = ticketMessage(DEPLOYMENT.programs.tredio, ownerSeed, BigInt(t.expiresAt));
  return inlineSignatureInstruction({ publicKey: Uint8Array.from(getAddressEncoder().encode(t.signer as Address)), signature: base64Decode(t.signature) }, message);
}
