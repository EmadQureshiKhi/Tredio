/**
 * The enclave rule (programs/tredio/src/instructions/oracle.rs `set_enclave_rule`) names an attested
 * signer that must stay in the signer set: `set_signers` refuses a set without it. The enclave makes a
 * new key at every restart, so rotating its key while the rule is on is three instructions in one
 * admin transaction (one multisig proposal): the rule off, the new set, the rule on for the new key with
 * the same fallback window and bound. Nothing in between is ever visible on chain.
 */
import type { Address, GetAccountInfoApi, Instruction, Rpc, TransactionSigner } from "@solana/kit";
import { fetchRegistryWithExtension, tredio } from "@tredio/sdk";

const OFF = "11111111111111111111111111111111" as Address;

/** `setSigners` (installing a set with `attested` in it), wrapped so the enclave rule follows the new key. */
export async function keepEnclaveRule(rpc: Rpc<GetAccountInfoApi>, registry: Address, admin: TransactionSigner, setSigners: Instruction, attested: Address): Promise<Instruction[]> {
  const { ext } = await fetchRegistryWithExtension(rpc, registry);
  if (!ext?.attested || ext.attested === attested) return [setSigners];
  const [fallbackAfter, fallbackMaxMoveBps] = [ext.fallbackAfter, ext.fallbackMaxMoveBps].map(BigInt) as [bigint, bigint];
  const rule = (key: Address) => tredio.getSetEnclaveRuleInstructionAsync({ registry, admin, attested: key, fallbackAfter, fallbackMaxMoveBps });
  return [await rule(OFF), setSigners, await rule(attested)];
}
