import { type Account, type Address, type EncodedAccount, fetchEncodedAccounts } from "@solana/kit";
import { COMMITMENT, rpc } from "./rpc";

/**
 * Batch account reads that tolerate accounts of an older layout. The program's account layouts
 * grew over time (trading accounts, outcome positions), and a few devnet accounts still hold the
 * older bytes; the generated fetchers throw on those, failing a whole batch. These reads skip any
 * account whose size is not the current one, or that does not decode, as if it did not exist.
 */

export type Maybe<T> = { exists: true; address: Address; data: T } | { exists: false; address: Address };

export async function fetchAllTolerant<T extends object>(addresses: readonly Address[], decode: (a: EncodedAccount) => Account<T>, size?: number): Promise<Maybe<T>[]> {
  const out: Maybe<T>[] = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const found = await fetchEncodedAccounts(rpc, chunk, COMMITMENT);
    for (const [k, a] of found.entries()) {
      const address = chunk[k]!;
      if (!a.exists || (size !== undefined && a.data.length !== size)) {
        out.push({ exists: false, address });
        continue;
      }
      try {
        out.push({ exists: true, address, data: decode(a).data });
      } catch {
        out.push({ exists: false, address });
      }
    }
  }
  return out;
}

export async function fetchTolerant<T extends object>(address: Address, decode: (a: EncodedAccount) => Account<T>, size?: number): Promise<Maybe<T>> {
  return (await fetchAllTolerant([address], decode, size))[0]!;
}
