import { sha256 } from "@noble/hashes/sha2.js";
import { type Address, getAddressEncoder, type Instruction, type TransactionSigner } from "@solana/kit";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstructionAsync, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { inlineSignatureInstruction, ownerChallenge as sdkOwnerChallenge, passkeyInstruction, ticketMessage, tredio } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "@/lib/config";
import { base64Decode, concatBytes } from "@/lib/solana/encoding";
import { FIRST_INSTRUCTION } from "@/lib/solana/tx";
import type { Assertion } from "./webauthn";

/**
 * Owner requests (programs/tredio/src/instructions/account.rs): granting and revoking sessions and
 * withdrawing USDC. A wallet owner signs `owner_call` itself; a passkey owner signs the request's
 * challenge, and `owner_call_passkey` carries the assertion right after a secp256r1 precompile
 * instruction that verifies it in place.
 */

export type OwnerAction = tredio.OwnerActionArgs;

export const ownerActions = {
  grant: (session: Address, expires: number, allowed: number, dailyCap: bigint): OwnerAction => ({ __kind: "GrantSession", fields: [{ session, expires: BigInt(expires), allowed, dailyCap }] }),
  revoke: (session: Address): OwnerAction => ({ __kind: "RevokeSession", session }),
  withdraw: (amount: bigint): OwnerAction => ({ __kind: "Withdraw", amount }),
};

/** The challenge a passkey signs for an owner request (see `ownerChallenge` in the SDK). */
export const ownerChallenge = (account: Address, nonce: bigint, action: OwnerAction): Uint8Array => sdkOwnerChallenge(account, nonce, action, DEPLOYMENT.programs.tredio);

/** Accounts a withdrawal needs: the vault, the destination token account and the token program. */
async function withdrawAccounts(action: OwnerAction, destinationOwner: Address | null) {
  if (action.__kind !== "Withdraw") return {};
  if (!destinationOwner) throw new Error("A withdrawal needs a destination wallet.");
  const [destination] = await findAssociatedTokenPda({ owner: destinationOwner, mint: DEPLOYMENT.accounts.usdcMint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return { destination, tokenProgram: TOKEN_PROGRAM_ADDRESS };
}

/** The destination's USDC token account, created if missing (paid by `payer`). */
async function destinationAta(action: OwnerAction, payer: TransactionSigner, destinationOwner: Address | null): Promise<Instruction[]> {
  if (action.__kind !== "Withdraw" || !destinationOwner) return [];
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
