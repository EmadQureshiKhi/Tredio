// What the sponsor pays for: the instructions a person (or a person's session) sends, and nothing
// that only the admin, the oracle or the keeper send. Those carry their own fee payers. Every
// sponsored transaction calls Tredio or its faucet; the other programs only come beside.
// Where the sponsor's own address may stand inside those instructions comes from the programs' IDLs
// (programs/idl), read when the service starts.
import { faucet, tredio } from "@tredio/sdk";
import faucetIdl from "../../../programs/idl/tredio_faucet.json";
import tredioIdl from "../../../programs/idl/tredio.json";
import { ATA, COMPUTE_BUDGET, ED25519, type InstructionSlots, MEMO, type Policy, SECP256R1 } from "./sponsor";

const hex = (b: ArrayLike<number>) => Buffer.from(Uint8Array.from(b)).toString("hex");

/** An Anchor IDL as far as the sponsor reads it: each instruction's discriminator and its accounts, in order. */
interface IdlAccount {
  name: string;
  signer?: boolean;
  /** A composite: its accounts take their places in the list where it stands. */
  accounts?: IdlAccount[];
}
export interface Idl {
  instructions: Array<{ name: string; discriminator: number[]; accounts: IdlAccount[] }>;
}

/**
 * The IDL account names that hold a rent payer: the only slots of a Tredio or faucet instruction the
 * sponsor may fill. `payer` signs for the rent of what an instruction opens. Where rent goes back
 * (`rent_payer`, when a position closes) is never the sponsor's slot in a transaction it pays for:
 * the keeper closes empty positions on its own fees, and the rent still returns to whoever paid it.
 * A refund inside a sponsored transaction would offset, in the sponsor's balance, rent it pays out
 * beside it (a token account its owner can close and keep), so what the sponsor books would hide it
 * (independent review, round 8).
 */
export const RENT_PAYERS: ReadonlySet<string> = new Set(["payer"]);

/** Each instruction's account slots as the program reads them (composites flattened in place), by discriminator in hex. */
export function slotsOf(idl: Idl): Map<string, InstructionSlots> {
  const flat = (list: IdlAccount[]): Array<{ name: string; signer: boolean }> => list.flatMap((a) => (a.accounts ? flat(a.accounts) : [{ name: a.name, signer: a.signer === true }]));
  return new Map(idl.instructions.map((ix) => [hex(ix.discriminator), { name: ix.name, accounts: flat(ix.accounts) }]));
}

/** Instructions the sponsor pays for whose discriminator the IDL does not know: their slots cannot be classified. */
export function unknownToIdl(sponsored: Record<string, ArrayLike<number>>, slots: ReadonlyMap<string, InstructionSlots>): string[] {
  return Object.entries(sponsored)
    .filter(([, d]) => !slots.has(hex(d)))
    .map(([name]) => name);
}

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

/**
 * The sponsor's policy for a deployment. The IDLs describe the programs' interfaces: the slots are
 * keyed by the deployment's program ids, and every instruction the sponsor pays for must be in its
 * program's IDL, or the service does not start (a stale IDL would leave its slots unclassified).
 */
export function policyFor(o: { tredio: string; faucet?: string; lookupTables?: string[]; usdcMint?: string }, idls: { tredio: Idl; faucet: Idl } = { tredio: tredioIdl, faucet: faucetIdl }): Policy {
  const byDisc = (m: Record<string, ArrayLike<number>>) => new Map(Object.entries(m).map(([name, d]) => [hex(d), name]));
  const instructions = new Map<string, ReadonlyMap<string, string>>([[o.tredio, byDisc(TREDIO_SPONSORED)]]);
  const tredioSlots = slotsOf(idls.tredio);
  const faucetSlots = slotsOf(idls.faucet);
  const unknown = [...unknownToIdl(TREDIO_SPONSORED, tredioSlots), ...(o.faucet ? unknownToIdl(FAUCET_SPONSORED, faucetSlots) : [])];
  if (unknown.length) throw new Error(`the programs' IDLs do not describe ${unknown.join(", ")}: rebuild programs/idl and regenerate the SDK`);
  const slots = new Map<string, ReadonlyMap<string, InstructionSlots>>([[o.tredio, tredioSlots]]);
  if (o.faucet) {
    instructions.set(o.faucet, byDisc(FAUCET_SPONSORED));
    slots.set(o.faucet, faucetSlots);
  }
  return {
    programs: new Set([o.tredio, COMPUTE_BUDGET, ED25519, SECP256R1, ATA, MEMO, ...(o.faucet ? [o.faucet] : [])]),
    instructions,
    slots,
    rentPayers: RENT_PAYERS,
    needs: NEEDS,
    lookupTables: new Set(o.lookupTables ?? []),
    ...(o.usdcMint ? { usdcMint: o.usdcMint } : {}),
  };
}
