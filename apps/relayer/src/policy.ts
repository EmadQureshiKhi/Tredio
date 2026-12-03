// What the sponsor pays for: the instructions a person (or a person's session) sends, and nothing
// that only the admin, the oracle or the keeper send. Those carry their own fee payers. Every
// sponsored transaction calls Tredio or its faucet; the other programs only come beside.
import { faucet, tredio } from "@tredio/sdk";
import { ATA, COMPUTE_BUDGET, ED25519, MEMO, type Policy, SECP256R1 } from "./sponsor";

const hex = (b: ArrayLike<number>) => Buffer.from(Uint8Array.from(b)).toString("hex");

/** Tredio instructions the sponsor pays for, by name. */
export const TREDIO_SPONSORED = {
  openWalletAccount: tredio.OPEN_WALLET_ACCOUNT_DISCRIMINATOR,
  openPasskeyAccount: tredio.OPEN_PASSKEY_ACCOUNT_DISCRIMINATOR,
  ownerCall: tredio.OWNER_CALL_DISCRIMINATOR,
  ownerCallPasskey: tredio.OWNER_CALL_PASSKEY_DISCRIMINATOR,
  deposit: tredio.DEPOSIT_DISCRIMINATOR,
  depositOutcome: tredio.DEPOSIT_OUTCOME_DISCRIMINATOR,
  depositCoins: tredio.DEPOSIT_COINS_DISCRIMINATOR,
  depositPool: tredio.DEPOSIT_POOL_DISCRIMINATOR,
  withdrawOutcome: tredio.WITHDRAW_OUTCOME_DISCRIMINATOR,
  withdrawCoins: tredio.WITHDRAW_COINS_DISCRIMINATOR,
  mintSets: tredio.MINT_SETS_DISCRIMINATOR,
  redeemSets: tredio.REDEEM_SETS_DISCRIMINATOR,
  redeemWinnings: tredio.REDEEM_WINNINGS_DISCRIMINATOR,
  place: tredio.PLACE_DISCRIMINATOR,
  cancel: tredio.CANCEL_DISCRIMINATOR,
  collect: tredio.COLLECT_DISCRIMINATOR,
  closePosition: tredio.CLOSE_POSITION_DISCRIMINATOR,
  requestOpen: tredio.REQUEST_OPEN_DISCRIMINATOR,
  requestClose: tredio.REQUEST_CLOSE_DISCRIMINATOR,
  addMargin: tredio.ADD_MARGIN_DISCRIMINATOR,
  buyCoin: tredio.BUY_COIN_DISCRIMINATOR,
  sellCoin: tredio.SELL_COIN_DISCRIMINATOR,
  claimCuration: tredio.CLAIM_CURATION_DISCRIMINATOR,
  createCurve: tredio.CREATE_CURVE_DISCRIMINATOR,
} as const;

/** Faucet instructions the sponsor pays for. */
export const FAUCET_SPONSORED = { drip: faucet.DRIP_DISCRIMINATOR } as const;

/**
 * Instructions the sponsor pays for only beside another in the same transaction:
 * - Anyone may open a trend's coin, and its rent is the sponsor's; so an opening is paid for only
 *   where a person also buys the coin (the program checks that buyer's session or wallet).
 * - A memo (named by the Memo program's address) is paid for only beside a Tredio deposit: it names
 *   what the payment is for, such as early access to a signals channel, and nothing else.
 * - A drip opens the drawing key's USDC account on the sponsor's rent, and the key can close it and
 *   keep that rent; so a drip is paid for only beside a deposit into a Tredio account (the app's
 *   `dripAndDeposit` sends both), never for a bare key.
 * - A token account (named by the Associated Token program's address; once a transaction, for the
 *   deployment's USDC only) is opened on the sponsor's rent only for a withdrawal to a wallet, which
 *   the owner's request carries (`destinationAta` in the app's owner calls).
 */
export const NEEDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["createCurve", ["buyCoin"]],
  [MEMO, ["deposit"]],
  ["drip", ["deposit"]],
  [ATA, ["ownerCall", "ownerCallPasskey"]],
]);

export function policyFor(o: { tredio: string; faucet?: string; lookupTables?: string[]; usdcMint?: string }): Policy {
  const byDisc = (m: Record<string, ArrayLike<number>>) => new Map(Object.entries(m).map(([name, d]) => [hex(d), name]));
  const instructions = new Map<string, ReadonlyMap<string, string>>([[o.tredio, byDisc(TREDIO_SPONSORED)]]);
  if (o.faucet) instructions.set(o.faucet, byDisc(FAUCET_SPONSORED));
  return {
    programs: new Set([o.tredio, COMPUTE_BUDGET, ED25519, SECP256R1, ATA, MEMO, ...(o.faucet ? [o.faucet] : [])]),
    instructions,
    needs: NEEDS,
    lookupTables: new Set(o.lookupTables ?? []),
    ...(o.usdcMint ? { usdcMint: o.usdcMint } : {}),
  };
}
