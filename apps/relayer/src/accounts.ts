// Tredio accounts and positions read on chain for the sponsor (sponsor.ts `actingFor`): who may act for
// an account (its wallet, its live sessions) and which account a position belongs to. An account seen
// is kept 15 seconds, so a burst of trades reads it once; one not found is read again next time, so an
// account opened a moment ago is seen at once; the sponsor reads an account fresh when a cached view
// does not show its signer (a session granted a moment ago).
import type { Address, Rpc, SolanaRpcApi } from "@solana/kit";
import { tredio } from "@tredio/sdk";
import type { AccountReader, AccountView } from "./sponsor";

const TTL_MS = 15_000;
const MAX_KEPT = 20_000;

async function readData(rpc: Rpc<SolanaRpcApi>, program: string, address: Address): Promise<Uint8Array | null> {
  const r = await rpc.getAccountInfo(address, { encoding: "base64", commitment: "confirmed" }).send();
  if (!r.value || r.value.owner !== program) return null;
  return Uint8Array.from(Buffer.from(r.value.data[0], "base64"));
}

const startsWith = (data: Uint8Array, disc: ArrayLike<number>) => data.length >= 8 && Array.from(disc).every((b, i) => data[i] === b);

/** `program`: the deployment's Tredio program id (deployments/<cluster>.json), which owns every account read here. */
export function chainAccounts(rpc: Rpc<SolanaRpcApi>, program: string, now: () => number = Date.now): AccountReader {
  const kept = new Map<string, { at: number; value: unknown }>();
  async function cached<T>(key: string, read: () => Promise<T | null>, fresh = false): Promise<T | null> {
    const hit = kept.get(key);
    if (!fresh && hit && now() - hit.at < TTL_MS) return hit.value as T;
    const value = await read();
    if (value !== null) {
      if (kept.size >= MAX_KEPT) kept.clear();
      kept.set(key, { at: now(), value });
    }
    return value;
  }
  return {
    account: (address, fresh) =>
      cached<AccountView>(
        `a:${address}`,
        async () => {
          const data = await readData(rpc, program, address);
          if (!data || !startsWith(data, tredio.TRADING_ACCOUNT_DISCRIMINATOR) || data.length !== tredio.getTradingAccountSize()) return null;
          const a = tredio.getTradingAccountDecoder().decode(data);
          return { kind: a.kind, wallet: a.wallet, sessions: a.sessions.map((s) => ({ key: s.key, expires: s.expires })) };
        },
        fresh,
      ),
    positionAccount: (address) =>
      cached<Address>(`p:${address}`, async () => {
        const data = await readData(rpc, program, address);
        if (!data || !startsWith(data, tredio.POSITION_DISCRIMINATOR) || data.length !== tredio.getPositionSize()) return null;
        return tredio.getPositionDecoder().decode(data).account;
      }),
  };
}
