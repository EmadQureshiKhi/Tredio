// The sponsor: pays the fees (and the rent) of Tredio transactions so a person needs no SOL.
// It co-signs a transaction only when every instruction is one it sponsors, its own address stands
// only where it pays rent, the compute price is bounded, every other signer has already signed, a
// simulation succeeds, and the signer that asks is within its limits. What the sponsor would spend is measured by that simulation (its balance
// before and after), and counts against hourly and daily budgets. While a request is in flight its
// worst case is held against those budgets, so requests sent together cannot all pass one check.
// With an allowance source (allowance.ts), the per-signer limits are the account's allowance, which
// grows with its real use, and every key of one account counts against that one allowance.
import {
  type Address,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isAddress,
  type KeyPairSigner,
  partiallySignTransaction,
  type ReadonlyUint8Array,
  type Rpc,
  type SolanaRpcApi,
  type Transaction,
  verifySignature,
  getAddressEncoder,
  getBase58Decoder,
} from "@solana/kit";
import { tredio } from "@tredio/sdk";
import type { Allowed, AllowanceSource } from "./allowance";
import type { TokenAccountClaim, TokenAccountLedger } from "./token-accounts";

export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111" as Address;
export const ED25519 = "Ed25519SigVerify111111111111111111111111111" as Address;
export const SECP256R1 = "Secp256r1SigVerify1111111111111111111111111" as Address;
/** The SPL Memo program: a memo names what a payment is for (signals early access). */
export const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address;
export const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as Address;

export class SponsorError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 402 | 429 | 503 = 400,
    readonly logs: string[] = [],
  ) {
    super(message);
  }
}

export interface Limits {
  /** Transactions one signer may have sponsored per hour and per day. */
  perSignerPerHour: number;
  perSignerPerDay: number;
  /** Lamports one signer may cost the sponsor per day (fees and rent). */
  lamportsPerSignerPerDay: number;
  /** Lamports the sponsor may spend in an hour and a day, all signers together. */
  lamportsPerHour: number;
  lamportsPerDay: number;
  /** Highest compute unit price accepted (micro-lamports). */
  maxMicroLamportsPerCu: bigint;
}

/**
 * Counts per key over a sliding window. Only keys with events inside the window are kept: reading
 * a key never stores it, a key whose events have all expired is dropped when read, and once a
 * window every key is swept, so keys nobody reads again do not pile up either.
 */
export class Window {
  private events = new Map<string, Array<{ at: number; n: number }>>();
  private swept: number;
  constructor(
    private readonly ms: number,
    private readonly now: () => number = Date.now,
  ) {
    this.swept = now();
  }
  /** Keys held now (for tests and health). */
  get size(): number {
    return this.events.size;
  }
  sum(key: string): number {
    const list = this.events.get(key);
    if (!list) return 0;
    return this.keep(key, list, this.now()).reduce((a, e) => a + e.n, 0);
  }
  add(key: string, n = 1): void {
    const t = this.now();
    if (t - this.swept >= this.ms) {
      this.swept = t;
      for (const [k, list] of this.events) this.keep(k, list, t);
    }
    const list = this.keep(key, this.events.get(key) ?? [], t);
    list.push({ at: t, n });
    this.events.set(key, list);
  }
  /** The key's events still inside the window; the key is dropped when none are. */
  private keep(key: string, list: Array<{ at: number; n: number }>, t: number) {
    const live = list.filter((e) => t - e.at < this.ms);
    if (live.length) this.events.set(key, live);
    else this.events.delete(key);
    return live;
  }
}

export interface Checked {
  tx: Transaction;
  /** The first signer other than the sponsor (a service key's own limits, and the flat terms without an account reader). */
  signer: Address;
  /** Every signer other than the sponsor, in order. */
  signers: Address[];
  /** The Tredio accounts the transaction acts for, in instruction order: whose allowance it counts against (see `Sponsor.actingFor`). */
  acts: Act[];
  programs: Address[];
  /** The named instructions, in order (programs without a name list show as their address). */
  instructions: string[];
  /** The most the transaction's fees can cost: 5,000 lamports a signature (precompile signatures too) and the priority fee at its compute unit limit. */
  maxFee: number;
  /** Token accounts it opens on the sponsor's rent, each the destination of a withdrawal beside it (see `TokenAccountLedger`). */
  tokenAccounts: TokenAccountClaim[];
  /** Where each of those token accounts is opened: the index of its idempotent create in the transaction. */
  openings: Array<{ tokenAccount: Address; instruction: number }>;
}

/**
 * A Tredio account a sponsored instruction names, and how its signer's right to act for it is shown:
 * - open: the instruction opens it (the program needs an activation ticket the backend signs only for a solved sign-up);
 * - passkey: an owner request whose passkey assertion the program verifies (any key may carry it);
 * - named: its `account` slot, for which a signer must be the account's wallet or one of its live sessions (read on chain).
 */
export type Act = { kind: "open" | "passkey" | "named"; account: Address };

/** A Tredio account as the sponsor reads it on chain: who may act for it. */
export interface AccountView {
  /** 0: a wallet owns it; 1: a passkey. */
  kind: number;
  wallet: Address;
  sessions: ReadonlyArray<{ key: Address; expires: bigint }>;
}

/** Reads Tredio accounts on chain (accounts.ts caches them briefly). */
export interface AccountReader {
  /** `fresh` skips the cache: a session granted a moment ago is not in a view read before it. */
  account(address: Address, fresh?: boolean): Promise<AccountView | null>;
}

/** The wait before the sponsor reads an account one last time for a signer it does not show yet. */
export const REREAD_MS = 1_500;
/** At most this many named accounts are read again fresh for a just-granted session (actingFor). */
export const MAX_REREAD_ACCOUNTS = 3;

/** The program's account kinds (programs/tredio/src/state.rs). */
export const KIND_WALLET = 0;

/** One instruction's account slots, in the order the program reads them, as its IDL names them. */
export interface InstructionSlots {
  /** The instruction's name in the IDL. */
  name: string;
  accounts: ReadonlyArray<{ name: string; signer: boolean }>;
}

/** What the sponsor pays for. */
export interface Policy {
  /** Programs any of whose instructions may appear (subject to `instructions`). */
  programs: ReadonlySet<string>;
  /** For a program listed here, only these instructions (8-byte discriminator in hex, to a name). */
  instructions: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** For Tredio and its faucet: each instruction's slots from the program's IDL (by discriminator in hex), which say where the sponsor may stand. */
  slots: ReadonlyMap<string, ReadonlyMap<string, InstructionSlots>>;
  /** The IDL account names that hold a rent payer: the only slots of those programs' instructions the sponsor may fill. */
  rentPayers: ReadonlySet<string>;
  /** An instruction that opens something anyone may open is paid for only beside one a person signs: name to the names it needs. */
  needs: ReadonlyMap<string, readonly string[]>;
  /** The only address lookup tables a sponsored transaction may use. */
  lookupTables: ReadonlySet<string>;
  /** The only mint a sponsored token account may be opened for (the deployment's USDC); without one, none is. */
  usdcMint?: string;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** Why an opening is refused (the app reads a refusal ending "is not sponsored" as one its wallet may pay for itself). */
const NO_LEDGER = "opening a token account on the sponsor's rent without its ledger";
export const ALREADY_OPENED = "the sponsor already opened this USDC token account once for this account, so opening it again";

/** Lamports a signature costs (the transaction's own and every precompile's). */
export const LAMPORTS_PER_SIGNATURE = 5_000;
/** The runtime's compute unit limits: per instruction without a limit instruction, and per transaction. */
const DEFAULT_UNITS_PER_INSTRUCTION = 200_000;
const MAX_UNITS = 1_400_000;
/**
 * Rent held for a transaction until its simulation measures what it costs. It is more than the most
 * one sponsored transaction opens: a coin's curve (175 bytes) and mint (82) beside the buyer's
 * holding (53) and the surfacer's earner (57), about 0.0061 SOL; an account (413 bytes) is 0.0038.
 */
export const RENT_HOLD_LAMPORTS = 10_000_000;
/**
 * Shares of the sponsor's hourly and daily SOL budgets that a group may use together, so no group can
 * use up what passkey accounts, which have no SOL of their own, depend on (independent review, round 8):
 * - self-opened: accounts opened on their own rent (no ticket, so no sign-up puzzle), which cost only
 *   rent to make however many earn an allowance; their owners have SOL, and past the share the app
 *   falls back to the wallet paying;
 * - x402: settling payments to the treasury, which anyone holding a little USDC can ask for.
 */
export const GROUP_SHARES = { "self-opened": 0.2, x402: 0.1 } as const;
export type Group = keyof typeof GROUP_SHARES;
export const SELF_OPENED_SHARE = GROUP_SHARES["self-opened"];
/** Waits before simulating again a transaction with a blockhash the sponsor's node does not show yet. */
export const BLOCKHASH_WAITS_MS = [800, 1_500] as const;
/** Waits before each read of a sent transaction, until it is found (about a minute in all). */
export const RECONCILE_DELAYS_MS = [3_000, 5_000, 10_000, 15_000, 30_000] as const;
const GROUP_FULL: Record<Group, string> = {
  "self-opened": "Accounts opened without a sign-up share a fifth of the sponsor's budget, used up for now; your wallet can pay instead.",
  x402: "The sponsor's share for settling payments is used up for now; try again in a little while.",
};
/** Requests checked, simulated or sent at once; more are answered 429. */
export const MAX_IN_FLIGHT = 32;

/** Priority fee in lamports: the price (micro-lamports per compute unit) at the limit, rounded up. */
export const priorityFee = (microLamportsPerCu: bigint, units: number): number => Number((microLamportsPerCu * BigInt(units) + 999_999n) / 1_000_000n);

/** The accounts of the Associated Token program's create instructions, in order. */
const ATA_ACCOUNTS = ["funding account", "token account", "owner", "mint", "system program", "token program"];
/** A token account's size in bytes (its rent is read from the cluster). */
const TOKEN_ACCOUNT_SIZE = 165;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/**
 * Whether a simulation's inner instructions show the token account opened by the instruction at
 * `index`: the Associated Token program calls the System program to create it (or, for an address
 * already holding lamports, to allocate it) only when it is not there yet. Anything the sponsor
 * cannot read as that counts as not opened.
 */
export function createdIn(inner: unknown, index: number, tokenAccount: Address): boolean {
  if (!Array.isArray(inner)) return false;
  const group = inner.find((g) => (g as { index?: unknown })?.index === index) as { instructions?: unknown } | undefined;
  if (!group || !Array.isArray(group.instructions)) return false;
  return group.instructions.some((i) => {
    const x = i as { programId?: unknown; parsed?: { type?: unknown; info?: { newAccount?: unknown; account?: unknown } } };
    if (x.programId !== SYSTEM_PROGRAM || !x.parsed) return false;
    return (x.parsed.type === "createAccount" && x.parsed.info?.newAccount === tokenAccount) || (x.parsed.type === "allocate" && x.parsed.info?.account === tokenAccount);
  });
}
const PROGRAM_NAMES: Record<string, string> = { [COMPUTE_BUDGET]: "the compute budget program", [ED25519]: "the Ed25519 precompile", [SECP256R1]: "the secp256r1 precompile", [MEMO]: "a memo" };

/** What each account slot of one instruction is, for the sponsor's own address and for lookup tables. */
interface SlotRules {
  /** The slot as a person reads it, for refusals ("deposit's depositor"). */
  name(slot: number): string;
  /** Whether the sponsor's address may fill the slot. */
  sponsorMay(slot: number): boolean;
  /** Whether the slot signs (or cannot be told apart from one that does), so it must be named in full. */
  signs(slot: number): boolean;
}

/**
 * Where the sponsor may stand inside an instruction. Its signature covers the whole message, so a
 * program sees it as a signer in every slot that names it: as a deposit's depositor it would
 * authorise moving its own USDC, as a drip's wallet it would draw on its own limit, as a perp
 * request's signer it would act for an account. So it may stand only where it pays rent: a slot the
 * program's IDL names as a rent payer (`payer`, `rent_payer`), and the funding account (the first)
 * of an associated token account it opens. Every other slot is refused, and so is every slot of an
 * instruction the sponsor cannot classify: a slot past the IDL's accounts, an instruction the IDL
 * does not describe, and every account of the compute budget, the precompiles and the Memo program
 * (a memo's accounts are its signers).
 */
function slotRules(program: Address, data: ReadonlyUint8Array | undefined, policy: Policy): SlotRules {
  if (program === ATA) return { name: (i) => `a token account's ${ATA_ACCOUNTS[i] ?? `account ${i}`}`, sponsorMay: (i) => i === 0, signs: (i) => i === 0 || i >= ATA_ACCOUNTS.length };
  const slots = data && data.length >= 8 ? policy.slots.get(program)?.get(hex(data.subarray(0, 8))) : undefined;
  if (slots) {
    return {
      name: (i) => (slots.accounts[i] ? `${slots.name}'s ${slots.accounts[i].name}` : `an extra account of ${slots.name}`),
      sponsorMay: (i) => policy.rentPayers.has(slots.accounts[i]?.name ?? ""),
      signs: (i) => slots.accounts[i]?.signer ?? true,
    };
  }
  return { name: (i) => (program === MEMO ? "a memo's signer" : `account ${i} of ${PROGRAM_NAMES[program] ?? program}`), sponsorMay: () => false, signs: () => true };
}

/** Decodes a wire transaction and checks it against the sponsor's rules (no chain reads). */
export async function check(wireBase64: string, sponsor: Address, policy: Policy, limits: Limits): Promise<Checked> {
  let tx: Transaction;
  try {
    tx = getTransactionDecoder().decode(Buffer.from(wireBase64, "base64"));
  } catch {
    throw new SponsorError("not a transaction");
  }
  const decoded = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (!("instructions" in decoded)) throw new SponsorError("only legacy and version 0 transactions are sponsored");
  const msg = decoded;
  // Lookup tables never hold signers or the programs instructions call, so the checks below stay
  // whole; only Tredio's own tables are accepted, so nobody can change one under a transaction.
  // In Solana's message format the signers are the first static keys, and every address read from a
  // table comes after all of them, so a table's address is never a signer; and the runtime refuses a
  // transaction that names one address twice (AccountLoadedTwice), so the sponsor, always static key
  // 0, cannot come back through a table at all. The sponsor does not read the table's contents here,
  // so a slot that signs is also refused when it is read from a table (see `slotRules`): such a
  // transaction would fail on chain anyway, and refusing it keeps every signer in view.
  for (const l of ("addressTableLookups" in msg ? msg.addressTableLookups : undefined) ?? []) {
    if (!policy.lookupTables.has(l.lookupTableAddress)) throw new SponsorError(`lookup table ${l.lookupTableAddress} is not sponsored`);
  }
  const keys = msg.staticAccounts;
  if (keys[0] !== sponsor) throw new SponsorError("the sponsor must be the fee payer");
  const programs: Address[] = [];
  const names: string[] = [];
  const acts: Act[] = [];
  /** Token accounts opened on the sponsor's rent (with the wallet each belongs to), and the destinations of withdrawals in this transaction (with the account each withdraws from). */
  const opened: Array<{ tokenAccount: Address; owner: Address | undefined; instruction: number }> = [];
  const destinations: Array<{ destination: Address; account: Address | undefined }> = [];
  let openings = 0;
  let price = 0n;
  let units: number | null = null;
  let precompileSignatures = 0;
  for (const ix of msg.instructions) {
    const program = keys[ix.programAddressIndex];
    if (!program) throw new SponsorError("an instruction's program comes from a lookup table");
    if (!policy.programs.has(program)) throw new SponsorError(`program ${program} is not sponsored`);
    if (program === ATA) {
      if (!(ix.data && ix.data.length === 1 && ix.data[0] === 1)) throw new SponsorError("only idempotent token account creation is sponsored");
      // Its accounts: payer, the token account, its owner, the mint, the system program, the token
      // program. The mint must be named in full (a lookup table's entry is not read here).
      const mint = keys[ix.accountIndices?.[3] ?? keys.length];
      if (!policy.usdcMint || mint !== policy.usdcMint) throw new SponsorError("a token account is sponsored only for Tredio's USDC, its mint named in full");
      if (++openings > 1) throw new SponsorError("a sponsored transaction opens at most one token account");
      const opens = keys[ix.accountIndices?.[1] ?? keys.length];
      if (!opens) throw new SponsorError("a sponsored token account must be named in full");
      opened.push({ tokenAccount: opens, owner: keys[ix.accountIndices?.[2] ?? keys.length], instruction: msg.instructions.indexOf(ix) });
    }
    if (program === COMPUTE_BUDGET) {
      const d = ix.data ?? new Uint8Array();
      if (d[0] === 3) {
        if (d.length !== 9) throw new SponsorError("a malformed compute price instruction");
        price = Buffer.from(d).readBigUInt64LE(1);
        if (price > limits.maxMicroLamportsPerCu) throw new SponsorError("compute price above the sponsor's limit");
      } else if (d[0] === 2) {
        if (d.length !== 5) throw new SponsorError("a malformed compute unit limit instruction");
        units = Buffer.from(d).readUInt32LE(1);
      }
    }
    // The sponsor's own address only where it pays rent, and every signing slot named in full.
    const rules = slotRules(program, ix.data, policy);
    for (const [slot, index] of (ix.accountIndices ?? []).entries()) {
      if (index >= keys.length) {
        if (rules.signs(slot)) throw new SponsorError(`${rules.name(slot)} signs, so it must be named in full, not read from a lookup table`);
      } else if (keys[index] === sponsor && !rules.sponsorMay(slot)) {
        throw new SponsorError(`the sponsor pays fees and rent only, so it cannot be ${rules.name(slot)}`);
      }
    }
    // A precompile instruction's first byte counts its signatures, each charged like the transaction's own.
    if (program === ED25519 || program === SECP256R1) precompileSignatures += ix.data?.[0] ?? 0;
    const listed = policy.instructions.get(program);
    if (listed) {
      const name = ix.data && ix.data.length >= 8 ? listed.get(hex(ix.data.subarray(0, 8))) : undefined;
      if (!name) throw new SponsorError(`this instruction of ${program} is not sponsored`);
      names.push(name);
      // The account it acts for, by the IDL's slot names (a slot read from a lookup table is not one a person's account sits in).
      const slots = policy.slots.get(program)?.get(hex(ix.data!.subarray(0, 8)));
      const at = (slot: string) => {
        const i = slots?.accounts.findIndex((a) => a.name === slot) ?? -1;
        const index = i >= 0 ? ix.accountIndices?.[i] : undefined;
        return index !== undefined && index < keys.length ? keys[index] : undefined;
      };
      const account = at("account");
      if (account) acts.push({ kind: name === "openWalletAccount" || name === "openPasskeyAccount" ? "open" : name === "ownerCallPasskey" ? "passkey" : "named", account });
      if (name === "ownerCall" || name === "ownerCallPasskey") {
        const action = ownerAction(name, ix.data!);
        if (action?.__kind === "Withdraw") destinations.push({ destination: action.destination, account });
      }
    } else names.push(program);
    programs.push(program);
  }
  // Compute budget, precompiles, token accounts and memos alone are never paid for: the sponsor pays
  // only where Tredio (or its faucet) is called, and the instructions that rent can be taken back
  // from come only beside one a person signs.
  if (!programs.some((p) => policy.instructions.has(p))) throw new SponsorError("a sponsored transaction needs a Tredio instruction");
  for (const [name, companions] of policy.needs) {
    if (names.includes(name) && !companions.some((c) => names.includes(c))) throw new SponsorError(`${name} is sponsored only beside ${companions.join(" or ")} in the same transaction`);
  }
  // A token account is opened on the sponsor's rent only as the destination a withdrawal in the same
  // transaction names (the owner signed that destination), never beside any other owner request.
  const tokenAccounts: TokenAccountClaim[] = [];
  for (const o of opened) {
    const w = destinations.find((d) => d.destination === o.tokenAccount);
    if (!w) throw new SponsorError("a token account is opened on the sponsor's rent only as the destination of a withdrawal in the same transaction");
    if (!o.owner || !w.account) throw new SponsorError("a sponsored token account's owner and the account withdrawing to it must be named in full");
    tokenAccounts.push({ tokenAccount: o.tokenAccount, owner: o.owner, account: w.account });
  }
  const limit = Math.min(units ?? DEFAULT_UNITS_PER_INSTRUCTION * msg.instructions.length, MAX_UNITS);
  const maxFee = LAMPORTS_PER_SIGNATURE * (msg.header.numSignerAccounts + precompileSignatures) + priorityFee(price, limit);
  // Every signer but the sponsor must have signed already, and correctly.
  const signers = keys.slice(0, msg.header.numSignerAccounts);
  const others: Address[] = [];
  let first: Address | null = null;
  for (const s of signers.slice(1)) {
    const sig = tx.signatures[s];
    if (!sig) throw new SponsorError(`missing the signature of ${s}`);
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(getAddressEncoder().encode(s)), "Ed25519", true, ["verify"]);
    if (!(await verifySignature(key, sig, tx.messageBytes))) throw new SponsorError(`bad signature by ${s}`);
    first ??= s;
    others.push(s);
  }
  if (!first) throw new SponsorError("a sponsored transaction needs a signer besides the sponsor");
  return { tx, signer: first, signers: others, acts, programs, instructions: names, maxFee, tokenAccounts, openings: opened.map((o) => ({ tokenAccount: o.tokenAccount, instruction: o.instruction })) };
}

/** An owner request's action, or null when its data does not decode. */
function ownerAction(name: "ownerCall" | "ownerCallPasskey", data: ReadonlyUint8Array): tredio.OwnerAction | null {
  try {
    return name === "ownerCall" ? tredio.getOwnerCallInstructionDataDecoder().decode(data).action : tredio.getOwnerCallPasskeyInstructionDataDecoder().decode(data).action;
  } catch {
    return null;
  }
}

/** Per-signer limits that differ from the defaults (a service key that signs for many accounts). */
export interface SignerLimits {
  perHour: number;
  perDay: number;
  lamportsPerDay: number;
}

/** Parses `address:perHour:perDay:solPerDay,...`. */
export function parseSignerLimits(value: string | undefined): Map<string, SignerLimits> {
  const out = new Map<string, SignerLimits>();
  for (const item of (value ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const [address, perHour, perDay, sol] = item.split(":");
    const n = [Number(perHour), Number(perDay), Number(sol)];
    if (!address || n.some((x) => !Number.isFinite(x) || x <= 0)) throw new Error(`SIGNER_LIMITS: "${item}" is not address:perHour:perDay:solPerDay`);
    out.set(address, { perHour: n[0]!, perDay: n[1]!, lamportsPerDay: Math.round(n[2]! * 1e9) });
  }
  return out;
}

/** Strips RPC keys out of a message before it is logged or answered. */
export function redact(message: string): string {
  return message.replace(/(api-key=)[^&\s"']+/gi, "$1...").replace(/(https?:\/\/[^\s"']*?)(\/[A-Za-z0-9_-]{24,})(?=[\s"'/]|$)/g, "$1/...");
}

export interface SponsorDeps {
  rpc: Rpc<SolanaRpcApi>;
  /** Waits before each read of a sent transaction to reconcile what it cost (RECONCILE_DELAYS_MS; tests pass short ones). */
  reconcileDelaysMs?: readonly number[];
  /** Waits before simulating again a transaction whose blockhash the sponsor's node does not know yet (BLOCKHASH_WAITS_MS). */
  blockhashWaitsMs?: readonly number[];
  sponsor: KeyPairSigner;
  policy: Policy;
  limits: Limits;
  /** Signers with their own limits (for example the Autopilot executor's key). */
  signerLimits?: ReadonlyMap<string, SignerLimits>;
  /** Each account's allowance; without one, every account (or signer) gets `limits`' per-signer terms. */
  allowances?: AllowanceSource;
  /**
   * Reads Tredio accounts on chain. With it, a transaction counts against the account it acts for, and
   * only a key that may act for that account is sponsored (see `actingFor`); without it, against its first signer.
   */
  accounts?: AccountReader;
  /** How long to wait before the last fresh read of an account that does not show the signer yet (default `REREAD_MS`). */
  rereadMs?: number;
  /** Requests handled at once before more are answered 429 (default `MAX_IN_FLIGHT`). */
  maxInFlight?: number;
  /**
   * Where token accounts opened on the sponsor's rent are claimed, once each, ever (token-accounts.ts).
   * Without one, the sponsor opens none: such a transaction is refused and the app's wallet pays.
   */
  tokenAccounts?: TokenAccountLedger;
  now?: () => number;
  log?: (fields: Record<string, unknown>, msg: string) => void;
}

/** Lamports (and, for a signer, one transaction) held against the budgets while a spend is in flight. */
export interface Hold {
  /** Holds `lamports` instead, still in flight (what a simulation measured). */
  resize(lamports: number): void;
  /** Books `lamports` as spent in place of the hold. */
  commit(lamports: number): void;
  /** Drops the hold: nothing was spent. */
  release(): void;
}

export class Sponsor {
  private hour: Window;
  private day: Window;
  /** What requests in flight hold, under the same keys as the windows. */
  private held = new Map<string, number>();
  private inFlight = 0;
  sponsored = 0;
  refused = 0;
  spentLamports = 0;
  /** Lamports booked after landing beyond what simulations showed (`reconcile`). */
  reconciled = 0;

  constructor(private readonly d: SponsorDeps) {
    this.hour = new Window(3_600_000, d.now);
    this.day = new Window(86_400_000, d.now);
  }

  private rent: Promise<number> | null = null;
  /** The rent of one token account (165 bytes) on this cluster, read once. */
  private tokenAccountRent(): Promise<number> {
    this.rent ??= this.d.rpc
      .getMinimumBalanceForRentExemption(BigInt(TOKEN_ACCOUNT_SIZE))
      .send()
      .then(
        (v) => Number(v),
        (e: unknown) => {
          this.rent = null;
          throw e;
        },
      );
    return this.rent;
  }

  /** Checks, simulates, signs and sends; returns the signature. */
  async sponsor(wireBase64: string): Promise<{ signature: string; lamports: number }> {
    if (this.inFlight >= (this.d.maxInFlight ?? MAX_IN_FLIGHT)) {
      this.refused++;
      this.d.log?.({ status: 429, reason: "busy", inFlight: this.inFlight }, "refused");
      throw new SponsorError("the sponsor is busy; try again in a moment", 429);
    }
    this.inFlight++;
    let hold: Hold | null = null;
    try {
      const c = await check(wireBase64, this.d.sponsor.address, this.d.policy, this.d.limits);
      if (c.tokenAccounts.length > 0 && !this.d.tokenAccounts) throw new SponsorError(`${NO_LEDGER} is not sponsored`);
      const own = await this.limitsForTransaction(c);
      // No await from the limit checks to the hold: what requests in flight hold counts in every check,
      // so requests sent together cannot all pass the same one. The hold comes after the signatures are
      // checked, so nobody can tie up another key's limits with a transaction it did not sign.
      const grows = own.allowed ? " Your free allowance grows with every day you trade." : "";
      if (this.used(this.hour, `tx:${own.bucket}`) >= own.perHour || this.used(this.day, `tx:${own.bucket}`) >= own.perDay) {
        throw new SponsorError(`This account used its free transactions for now; try again later.${grows}`, 429);
      }
      if (this.used(this.day, `lamports:${own.bucket}`) >= own.lamportsPerDay) throw new SponsorError(`This account used its free SOL for today.${grows}`, 429);
      this.checkBudget();
      const group: Group | null = own.allowed?.standing.selfOpened && own.allowed.standing.label === 0 ? "self-opened" : null;
      if (group) this.checkGroupBudget(group);
      // A request the program has not accepted yet (an opening, a passkey request) is held under the key
      // that sent it, and booked to its account only once its simulation passes: forged requests naming
      // someone's account, however many are in flight, never use up that account's allowance.
      hold = this.hold(own.heldAs, c.maxFee + RENT_HOLD_LAMPORTS, own.bucket, group);
      const signed = await partiallySignTransaction([this.d.sponsor.keyPair], c.tx);
      const wire = getBase64EncodedWireTransaction(signed);
      // Simulate with every signature in place, reading the sponsor's balance before and after. Nothing
      // in a sponsored transaction pays the sponsor (see RENT_PAYERS), so what leaves its balance is
      // what it pays out, never netted against a refund.
      const before = (await this.d.rpc.getBalance(this.d.sponsor.address, { commitment: "confirmed" }).send()).value;
      const simulate = () =>
        this.d.rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: true, commitment: "confirmed", innerInstructions: true, accounts: { addresses: [this.d.sponsor.address], encoding: "base64" } }).send();
      let sim = await simulate();
      // A blockhash the app read from a node a little ahead of the sponsor's is valid there within a second or two.
      for (const wait of this.d.blockhashWaitsMs ?? BLOCKHASH_WAITS_MS) {
        if (sim.value.err !== "BlockhashNotFound") break;
        await new Promise((r) => setTimeout(r, wait));
        sim = await simulate();
      }
      if (sim.value.err) throw new SponsorError(`the transaction fails: ${JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`, 400, [...(sim.value.logs ?? [])].slice(-12));
      const after = sim.value.accounts?.[0]?.lamports ?? before;
      // A token account the simulation found already there cost nothing in it, but its owner can close
      // it before the transaction lands, and then the sponsor pays its rent after all: such an opening
      // is booked at the full rent (independent review, round 8).
      const unseen = c.openings.filter((o) => !createdIn(sim.value.innerInstructions, o.instruction, o.tokenAccount)).length;
      const unseenRent = unseen > 0 ? unseen * (await this.tokenAccountRent()) : 0;
      // The fee is charged on top of what the simulation shows moving.
      const lamports = Math.max(0, Number(before - BigInt(after))) + unseenRent + LAMPORTS_PER_SIGNATURE * Object.keys(signed.signatures).length;
      hold.resize(lamports);
      // A token account it opens is claimed now, once the simulation showed the transaction works (a
      // failing or forged one claims nothing), and before it goes out: a claim that exists already means
      // the sponsor opened that token account once for this trading account, and its owner may have
      // closed it since to keep the rent.
      for (const t of c.tokenAccounts) {
        let first: boolean;
        try {
          first = await this.d.tokenAccounts!.claim(t);
        } catch (e) {
          // Unknown is refused as unavailable, so the app's wallet pays instead of the sponsor paying twice.
          this.d.log?.({ tokenAccount: t.tokenAccount, error: redact(String((e as Error)?.message ?? e)).slice(0, 200) }, "token account ledger did not answer");
          throw new SponsorError("the sponsor cannot open token accounts right now; try again in a little while", 503);
        }
        if (!first) throw new SponsorError(`${ALREADY_OPENED} is not sponsored`);
      }
      const signature = await this.d.rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: true, maxRetries: 3n }).send();
      hold.commit(lamports);
      this.track(this.reconcile(signature, lamports, own.bucket, group));
      this.sponsored++;
      this.d.log?.({ signer: c.signer, bucket: own.bucket, lamports, signature, instructions: c.instructions.join(",") }, "sponsored");
      return { signature, lamports };
    } catch (e) {
      hold?.release();
      this.refused++;
      if (e instanceof SponsorError) {
        this.d.log?.({ status: e.status, reason: e.message }, "refused");
        throw e;
      }
      // An RPC failure or anything unexpected: logged in full (keys redacted), answered as 503.
      const message = redact(String((e as Error)?.message ?? e));
      this.d.log?.({ status: 503, error: message.slice(0, 500), cause: redact(String((e as { cause?: unknown })?.cause ?? "")).slice(0, 300) || undefined }, "could not sponsor");
      throw new SponsorError(`could not sponsor: ${message.slice(0, 200)}`, 503);
    } finally {
      this.inFlight--;
    }
  }

  /**
   * Holds `lamports` against the sponsor's hourly and daily budgets (all signers together) for a spend
   * outside `sponsor`, such as an x402 settlement; refuses with 503 once those budgets are spent.
   */
  reserve(lamports: number): Hold {
    this.checkBudget();
    this.checkGroupBudget("x402");
    return this.hold(null, lamports, null, "x402");
  }

  /**
   * The Tredio account a checked transaction acts for: the first it names whose right to act it shows.
   * One it opens (the program needs an activation ticket) and one a passkey request names (the program
   * checks the assertion) count as shown; any other must have, among the transaction's signers, its
   * wallet (a wallet-owned account) or one of its live session keys, read on chain. So a key is charged
   * to the account it acts for, never to another that granted it a session, and a key that acts for
   * no account is not sponsored at all.
   */
  async actingFor(c: Pick<Checked, "acts" | "signers">): Promise<{ account: Address; proven: boolean } | null> {
    const reader = this.d.accounts;
    if (!reader) return null;
    const nowSec = BigInt(Math.floor((this.d.now ?? Date.now)() / 1000));
    const mayAct = (view: AccountView | null) => !!view && ((view.kind === KIND_WALLET && c.signers.includes(view.wallet)) || view.sessions.some((s) => s.expires > nowSec && c.signers.includes(s.key)));
    const named: Address[] = [];
    for (const act of c.acts) {
      // Not proven here: the program checks the activation ticket or the passkey's assertion, which the simulation runs.
      if (act.kind === "open" || act.kind === "passkey") return { account: act.account, proven: false };
      const account = act.account;
      if (mayAct(await reader.account(account))) return { account, proven: true };
      if (!named.includes(account)) named.push(account);
    }
    // A transaction may name many accounts it does not act for; re-reading each of them (twice, with a
    // wait between) would let one request hold an in-flight place for seconds, so only the first few are.
    named.splice(MAX_REREAD_ACCOUNTS);
    // A session granted a moment ago (often by the transaction just before this one, whose read is
    // cached) is not in that view: read each named account again, then once more after the RPC catches up.
    for (const wait of [0, this.d.rereadMs ?? REREAD_MS]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      for (const account of named) if (mayAct(await reader.account(account, true))) return { account, proven: true };
    }
    return null;
  }

  /**
   * The limits a checked transaction counts against and the key its use is booked under (`bucket`),
   * and the key it is held under while in flight (`heldAs`): the same, except for a request the
   * program has yet to accept, held under the key that sent it until its simulation passes.
   */
  async limitsForTransaction(c: Checked): Promise<SignerLimits & { bucket: string; heldAs: string; allowed: Allowed | null }> {
    for (const s of c.signers) {
      const fixed = this.d.signerLimits?.get(s);
      if (fixed) return { ...fixed, bucket: s, heldAs: s, allowed: null };
    }
    if (!this.d.accounts) {
      const flat = await this.limitsFor(c.signer);
      return { ...flat, heldAs: flat.bucket };
    }
    const acting = await this.actingFor(c);
    if (!acting) throw new SponsorError("The sponsor pays only for a key acting for its own Tredio account: its wallet or one of its sessions.", 400);
    const heldAs = (bucket: string) => (acting.proven ? bucket : `key:${c.signer}`);
    if (this.d.allowances) {
      const a = await this.d.allowances.ofAccount(acting.account);
      return { perHour: a.allowance.perHour, perDay: a.allowance.perDay, lamportsPerDay: Math.round(a.allowance.solPerDay * 1e9), bucket: a.bucket, heldAs: heldAs(a.bucket), allowed: a };
    }
    const l = this.d.limits;
    const bucket = `acct:${acting.account}`;
    return { perHour: l.perSignerPerHour, perDay: l.perSignerPerDay, lamportsPerDay: l.lamportsPerSignerPerDay, bucket, heldAs: heldAs(bucket), allowed: null };
  }

  /**
   * The limits that apply to `signer` and the key its use counts under: a service key's own limits
   * (by the key), else its account's allowance (by the account), else the flat per-signer terms.
   */
  async limitsFor(signer: string): Promise<SignerLimits & { bucket: string; allowed: Allowed | null }> {
    const fixed = this.d.signerLimits?.get(signer);
    if (fixed) return { ...fixed, bucket: signer, allowed: null };
    if (this.d.allowances) {
      const a = await this.d.allowances.of(signer);
      return { perHour: a.allowance.perHour, perDay: a.allowance.perDay, lamportsPerDay: Math.round(a.allowance.solPerDay * 1e9), bucket: a.bucket, allowed: a };
    }
    const l = this.d.limits;
    return { perHour: l.perSignerPerHour, perDay: l.perSignerPerDay, lamportsPerDay: l.lamportsPerSignerPerDay, bucket: signer, allowed: null };
  }

  /**
   * What `signer` (or its account, with an allowance source) has used today and may still use, with
   * the account and the standing its allowance comes from; refuses (400) anything but a Solana address.
   */
  async usage(signer: string) {
    if (!isAddress(signer)) throw new SponsorError("not a Solana address", 400);
    const { bucket, allowed, ...limits } = await this.limitsFor(signer);
    return {
      limits,
      account: allowed?.account ?? null,
      standing: allowed?.standing ?? null,
      lastHour: this.hour.sum(`tx:${bucket}`),
      lastDay: this.day.sum(`tx:${bucket}`),
      lamportsLastDay: this.day.sum(`lamports:${bucket}`),
    };
  }

  budgets() {
    return { spentLastHour: this.hour.sum("lamports"), spentLastDay: this.day.sum("lamports"), heldLamports: this.held.get("lamports") ?? 0 };
  }

  /** Keys the sponsor keeps in memory now (the windows' and the holds'). */
  get trackedKeys(): number {
    return this.hour.size + this.day.size + this.held.size;
  }

  /** Booked plus held by requests in flight. */
  private used(w: Window, key: string): number {
    return w.sum(key) + (this.held.get(key) ?? 0);
  }

  private reconciling = new Set<Promise<void>>();
  private track(p: Promise<void>): void {
    this.reconciling.add(p);
    void p.finally(() => this.reconciling.delete(p));
  }

  /** Resolves once every sent transaction's cost has been reconciled (tests, and a clean stop). */
  async settled(): Promise<void> {
    while (this.reconciling.size) await Promise.all([...this.reconciling]);
  }

  /**
   * Once a sponsored transaction lands, what it cost the sponsor on chain (its balance change as the fee
   * payer) is booked on top of what the simulation showed, when it is more: an account the simulation found
   * already there may be closed before the transaction lands and opened again on the sponsor's rent (a
   * token account's owner can close it at any time; the faucet's draw opens one). Only ever adds, so a
   * booking the simulation overstated stays as it is (independent review, round 8).
   */
  private async reconcile(signature: string, booked: number, bucket: string, group: Group | null): Promise<void> {
    for (const wait of this.d.reconcileDelaysMs ?? RECONCILE_DELAYS_MS) {
      // Unreferenced: a reconcile still waiting never keeps the process alive on its own.
      await new Promise<void>((r) => (setTimeout(r, wait) as { unref?: () => void }).unref?.());
      let tx: { meta: { preBalances: readonly (bigint | number)[]; postBalances: readonly (bigint | number)[] } | null } | null;
      try {
        tx = (await this.d.rpc.getTransaction(signature as never, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "base64" }).send()) as typeof tx;
      } catch {
        continue;
      }
      if (!tx?.meta) continue;
      const actual = Number(BigInt(tx.meta.preBalances[0] ?? 0) - BigInt(tx.meta.postBalances[0] ?? 0));
      const extra = actual - booked;
      if (extra > 0) {
        this.hour.add("lamports", extra);
        this.day.add("lamports", extra);
        this.day.add(`lamports:${bucket}`, extra);
        if (group) {
          this.hour.add(`lamports:group:${group}`, extra);
          this.day.add(`lamports:group:${group}`, extra);
        }
        this.spentLamports += extra;
        this.reconciled += extra;
        this.d.log?.({ signature, bucket, booked, actual, extra }, "reconciled");
      }
      return;
    }
    this.d.log?.({ signature, bucket, booked }, "not found to reconcile");
  }

  private checkBudget(): void {
    const l = this.d.limits;
    if (this.used(this.hour, "lamports") >= l.lamportsPerHour || this.used(this.day, "lamports") >= l.lamportsPerDay) throw new SponsorError("the sponsor reached its budget for now; try again in a little while", 503);
  }

  /** A group's share of the sponsor's budgets (GROUP_SHARES). */
  private checkGroupBudget(group: Group): void {
    const l = this.d.limits;
    const key = `lamports:group:${group}`;
    const share = GROUP_SHARES[group];
    if (this.used(this.hour, key) >= l.lamportsPerHour * share || this.used(this.day, key) >= l.lamportsPerDay * share) throw new SponsorError(GROUP_FULL[group], group === "x402" ? 503 : 429);
  }

  /** What each group has used of the sponsor's budgets in the last hour and day (lamports). */
  groupSpend(): Record<Group, { lastHour: number; lastDay: number }> {
    const of = (g: Group) => ({ lastHour: this.hour.sum(`lamports:group:${g}`), lastDay: this.day.sum(`lamports:group:${g}`) });
    return { "self-opened": of("self-opened"), x402: of("x402") };
  }

  /**
   * Holds `lamports` (and one transaction for `signer`) until committed or released, whichever comes
   * first; a commit books the spend under `bookAs` (default `signer`), and under `group` when given.
   */
  private hold(signer: string | null, lamports: number, bookAs: string | null = signer, group: Group | null = null): Hold {
    const bump = (key: string, by: number) => {
      const v = (this.held.get(key) ?? 0) + by;
      if (v > 0) this.held.set(key, v);
      else this.held.delete(key);
    };
    const lamportKeys = [...(signer ? ["lamports", `lamports:${signer}`] : ["lamports"]), ...(group ? [`lamports:group:${group}`] : [])];
    let amount = lamports;
    let open = true;
    const close = () => {
      if (!open) return false;
      open = false;
      if (signer) bump(`tx:${signer}`, -1);
      for (const k of lamportKeys) bump(k, -amount);
      return true;
    };
    if (signer) bump(`tx:${signer}`, 1);
    for (const k of lamportKeys) bump(k, amount);
    return {
      resize: (n) => {
        if (!open) return;
        for (const k of lamportKeys) bump(k, n - amount);
        amount = n;
      },
      commit: (n) => {
        if (!close()) return;
        this.hour.add("lamports", n);
        this.day.add("lamports", n);
        if (group) {
          this.hour.add(`lamports:group:${group}`, n);
          this.day.add(`lamports:group:${group}`, n);
        }
        if (bookAs) {
          this.hour.add(`tx:${bookAs}`);
          this.day.add(`tx:${bookAs}`);
          this.day.add(`lamports:${bookAs}`, n);
        }
        this.spentLamports += n;
      },
      release: () => void close(),
    };
  }
}

export const base58 = getBase58Decoder();
