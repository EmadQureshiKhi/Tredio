import { getCompiledTransactionMessageDecoder, type ReadonlyUint8Array } from "@solana/kit";

/** Solana's compute budget program: limits and priority fees. */
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

type AnyCompiled = ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>;
/** Legacy and v0 messages, which list their instructions (Tredio builds v0). */
type Compiled = Extract<AnyCompiled, { instructions: unknown }>;
const listsInstructions = (m: AnyCompiled): m is Compiled => "instructions" in m;

/**
 * Each instruction as program, accounts and data, with every account named by its address (or, for
 * an address lookup table entry, by its table and index), so two messages compare by meaning even
 * when added accounts shift the indices.
 */
function resolved(m: Compiled): string[] {
  const statics = m.staticAccounts as readonly string[];
  const lookups = (m as { addressTableLookups?: ReadonlyArray<{ lookupTableAddress: string; writableIndexes: readonly number[]; readonlyIndexes: readonly number[] }> }).addressTableLookups ?? [];
  // Loaded addresses follow the static ones: every table's writable entries, then every table's read-only ones.
  const loaded = [
    ...lookups.flatMap((l) => l.writableIndexes.map((i) => `${l.lookupTableAddress}#${i}`)),
    ...lookups.flatMap((l) => l.readonlyIndexes.map((i) => `${l.lookupTableAddress}#${i}`)),
  ];
  const name = (i: number) => (i < statics.length ? statics[i]! : (loaded[i - statics.length] ?? `?${i}`));
  return m.instructions.map((ix) => {
    const data = ix.data ? Array.from(ix.data as ReadonlyUint8Array).join(",") : "";
    return `${name(ix.programAddressIndex)}|${(ix.accountIndices ?? []).map(name).join(",")}|${data}`;
  });
}

/**
 * Whether a wallet's version of a message differs from the app's only in its compute budget (an
 * added or changed priority fee or compute limit), with the same fee payer and the same blockhash.
 * Such a message can still go to the sponsor, which simulates it and caps the priority fee itself.
 */
export function onlyBudgetChanged(before: ReadonlyUint8Array, after: ReadonlyUint8Array, feePayer: string): boolean {
  const dec = getCompiledTransactionMessageDecoder();
  let a: AnyCompiled;
  let b: AnyCompiled;
  try {
    a = dec.decode(before);
    b = dec.decode(after);
  } catch {
    return false;
  }
  if (!listsInstructions(a) || !listsInstructions(b)) return false;
  if (b.staticAccounts[0] !== feePayer || a.staticAccounts[0] !== feePayer) return false;
  if (a.lifetimeToken !== b.lifetimeToken) return false;
  // The signers must stay the same: a wallet may not add one the app did not ask for.
  const signersOf = (m: Compiled) => (m.staticAccounts as readonly string[]).slice(0, m.header.numSignerAccounts).join(",");
  if (signersOf(a) !== signersOf(b)) return false;
  const rest = (m: Compiled) => resolved(m).filter((ix) => !ix.startsWith(`${COMPUTE_BUDGET_PROGRAM}|`));
  const ra = rest(a);
  const rb = rest(b);
  return ra.length === rb.length && ra.every((x, i) => x === rb[i]);
}
