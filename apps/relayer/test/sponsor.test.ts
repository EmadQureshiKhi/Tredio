import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  type Instruction,
  type KeyPairSigner,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type TransactionMessageBytes,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstructionAsync, getTransferCheckedInstruction, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { faucet, tredio, withRemainingAccounts } from "@tredio/sdk";
import faucetIdl from "../../../programs/idl/tredio_faucet.json";
import tredioIdl from "../../../programs/idl/tredio.json";
import { type Idl, policyFor, slotsOf } from "../src/policy";
import { ATA, type AccountReader, type AccountView, check, COMPUTE_BUDGET, createdIn, ED25519, MAX_REREAD_ACCOUNTS, MEMO, parseSignerLimits, RENT_HOLD_LAMPORTS, redact, Sponsor, SponsorError, Window } from "../src/sponsor";
import { allowedRequirements, paymentCost, X402_MAX_COMPUTE_UNITS, x402Routes } from "../src/x402";
import { MemoryTokenAccounts, type TokenAccountClaim, tokenAccountClaimMessage } from "../src/token-accounts";

const PROGRAM = "HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN" as Address;
const FAUCET = "8ezGsPiLTYxdEHz7NBiJL3Rx8fDYGG4tCKNpt21iRvMx" as Address;
const TABLE = "4mWQ8z5tQhBrUuAx8dWm6pTLhC2b1n2cG3nN9W8nXv5s" as Address;
const CONFIG = "7WYovdfeTKFxBJfXrXVP9xCaKLecYG9XbY4X3hnY6r3e" as Address;
const USDC = "3foYreJC49R3oCE1bUjcPjUDKkk1K9FFNzfB5x4N6egF" as Address;
const OTHER_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" as Address;
const limits = { perSignerPerHour: 10, perSignerPerDay: 10, lamportsPerSignerPerDay: 1_000_000, lamportsPerHour: 100_000_000, lamportsPerDay: 100_000_000, maxMicroLamportsPerCu: 100_000n };
const blockhash = { blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 1n };
const policy = policyFor({ tredio: PROGRAM, faucet: FAUCET, lookupTables: [TABLE], usdcMint: USDC });

const data = (disc: ArrayLike<number>) => Uint8Array.from([...Array.from(disc), 1, 2, 3]);

/** An instruction of another program, given the transaction's sponsor and user (the default program's take only data). */
type Make = (k: { sponsor: Address; user: Address }) => Instruction | Promise<Instruction>;
/** The app's withdrawal token account (frontend/src/lib/account/owner.ts `destinationAta`), the sponsor paying. */
const tokenAccount = (mint: Address = USDC): Make => async (k) => getCreateAssociatedTokenIdempotentInstructionAsync({ payer: createNoopSigner(k.sponsor), owner: k.user, mint });
/** The user's USDC token account: what a withdrawal to the user's wallet names as its destination. */
const userAta = async (user: Address, mint: Address = USDC) => (await findAssociatedTokenPda({ owner: user, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
/** An owner request (a wallet's, or a passkey's) for `action`, the user signing; `to` names a withdrawal's destination (the user's own token account by default). */
const ownerRequest = (passkey: boolean, kind: "Withdraw" | "RevokeSession" = "Withdraw", to?: Address): Make => async (k) => {
  const action = kind === "Withdraw" ? { __kind: "Withdraw" as const, amount: 1_000_000n, destination: to ?? (await userAta(k.user)) } : { __kind: "RevokeSession" as const, session: k.user };
  const d = passkey ? tredio.getOwnerCallPasskeyInstructionDataEncoder().encode({ auth: new Uint8Array(37), clientJson: new Uint8Array(8), action }) : tredio.getOwnerCallInstructionDataEncoder().encode({ action });
  return { programAddress: PROGRAM, accounts: [{ address: CONFIG, role: AccountRole.READONLY }, { address: CONFIG, role: AccountRole.READONLY }, { address: k.user, role: AccountRole.READONLY_SIGNER }], data: Uint8Array.from(d) };
};
/** The user signs `make`'s instruction as an extra account (as the app's `signedBy` does), so only the instructions differ from a sponsored transaction. */
const userSigns = (make: Make): Make => async (k) => {
  const ix = await make(k);
  return { ...ix, accounts: [...(ix.accounts ?? []), { address: k.user, role: AccountRole.READONLY_SIGNER }] };
};
const onFaucet = (disc: ArrayLike<number>): Make => (k) => ({ programAddress: FAUCET, accounts: [{ address: k.user, role: AccountRole.READONLY_SIGNER }], data: data(disc) });

type Compiled = ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>;

async function build(opts: { sponsorKey?: KeyPairSigner; userKey?: KeyPairSigner; feePayer?: Address; program?: Address; ixs?: Array<Uint8Array | Make>; sign?: boolean; price?: bigint; units?: number; table?: Address; tableHolds?: Address[]; memo?: string; edit?: (m: Compiled) => Compiled } = {}) {
  const sponsor = opts.sponsorKey ?? (await generateKeyPairSigner());
  const user = opts.userKey ?? (await generateKeyPairSigner());
  const k = { sponsor: sponsor.address, user: user.address };
  const main: Instruction[] = [];
  for (const d of opts.ixs ?? [data(tredio.DEPOSIT_DISCRIMINATOR)]) {
    main.push(
      d instanceof Uint8Array
        ? {
            programAddress: opts.program ?? PROGRAM,
            accounts: [
              { address: user.address, role: AccountRole.READONLY_SIGNER },
              { address: CONFIG, role: AccountRole.READONLY },
            ],
            data: d,
          }
        : await d(k),
    );
  }
  const ixs: Instruction[] = [
    ...(opts.units !== undefined ? [getSetComputeUnitLimitInstruction({ units: opts.units })] : []),
    ...(opts.price !== undefined ? [{ programAddress: COMPUTE_BUDGET, accounts: [], data: Uint8Array.from([3, ...new Uint8Array(new BigUint64Array([opts.price]).buffer)]) }] : []),
    ...main,
    ...(opts.memo !== undefined ? [{ programAddress: MEMO, accounts: [], data: new TextEncoder().encode(opts.memo) }] : []),
  ];
  let msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(opts.feePayer ?? sponsor.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions(ixs, m));
  if (opts.table) msg = compressTransactionMessageUsingAddressLookupTables(msg, { [opts.table]: opts.tableHolds ?? [CONFIG] }) as typeof msg;
  let tx = compileTransaction(msg);
  // A message no client library would compile, edited by hand and signed as it stands.
  if (opts.edit) tx = { ...tx, messageBytes: getCompiledTransactionMessageEncoder().encode(opts.edit(getCompiledTransactionMessageDecoder().decode(tx.messageBytes))) as TransactionMessageBytes };
  const signed = opts.sign === false ? tx : await partiallySignTransaction([user.keyPair], tx);
  return { wire: getBase64EncodedWireTransaction(signed), sponsor: sponsor.address, user: user.address };
}

const refuses = async (p: Promise<unknown>, msg: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(SponsorError);
  expect((e as Error).message).toContain(msg);
};

describe("what the sponsor co-signs", () => {
  test("a Tredio instruction the user signed, with the sponsor as fee payer", async () => {
    const t = await build({ price: 10_000n });
    const c = await check(t.wire, t.sponsor, policy, limits);
    expect(c.signer).toBe(t.user);
    expect(c.instructions).toEqual([COMPUTE_BUDGET, "deposit"]);
  });
  test("not another fee payer, another program, a missing or bad signature, or an expensive compute price", async () => {
    const other = await generateKeyPairSigner();
    let t = await build({ feePayer: other.address });
    await refuses(check(t.wire, (await build()).sponsor, policy, limits), "fee payer");
    t = await build({ program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address });
    await refuses(check(t.wire, t.sponsor, policy, limits), "is not sponsored");
    t = await build({ sign: false });
    await refuses(check(t.wire, t.sponsor, policy, limits), "missing the signature");
    t = await build({ price: 10_000_000n });
    await refuses(check(t.wire, t.sponsor, policy, limits), "compute price");
    await refuses(check("bm90IGEgdHg=", t.sponsor, policy, limits), "not a transaction");
  });
  test("only the instructions people send: never the admin's, the oracle's or the keeper's", async () => {
    for (const disc of [tredio.SET_CONFIG_DISCRIMINATOR, tredio.SUBMIT_REPORT_DISCRIMINATOR, tredio.LIST_TREND_DISCRIMINATOR, tredio.SET_LABEL_DISCRIMINATOR, tredio.WITHDRAW_FEES_DISCRIMINATOR, tredio.SETTLE_SERIES_DISCRIMINATOR, tredio.OPEN_SERIES_DISCRIMINATOR, tredio.EXECUTE_PERP_DISCRIMINATOR]) {
      const t = await build({ ixs: [data(disc)] });
      await refuses(check(t.wire, t.sponsor, policy, limits), "instruction");
    }
    const short = await build({ ixs: [Uint8Array.from([1, 2])] });
    await refuses(check(short.wire, short.sponsor, policy, limits), "instruction");
    for (const disc of [tredio.PLACE_DISCRIMINATOR, tredio.REQUEST_OPEN_DISCRIMINATOR, tredio.OWNER_CALL_PASSKEY_DISCRIMINATOR, tredio.OPEN_PASSKEY_ACCOUNT_DISCRIMINATOR]) {
      const t = await build({ ixs: [data(disc)] });
      expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toHaveLength(1);
    }
  });
  test("the faucet's drip only beside a deposit into a Tredio account (the app's dripAndDeposit), and never its admin mint", async () => {
    let t = await build({ ixs: [onFaucet(faucet.DRIP_DISCRIMINATOR), data(tredio.DEPOSIT_DISCRIMINATOR)] });
    expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(["drip", "deposit"]);
    t = await build({ program: FAUCET, ixs: [data(faucet.DRIP_DISCRIMINATOR)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "drip is sponsored only beside deposit");
    t = await build({ ixs: [onFaucet(faucet.DRIP_DISCRIMINATOR), data(tredio.PLACE_DISCRIMINATOR)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "drip is sponsored only beside deposit");
    t = await build({ program: FAUCET, ixs: [data(faucet.ADMIN_MINT_DISCRIMINATOR)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "instruction");
  });
  test("compute budget, precompiles, token accounts or memos alone are never paid for", async () => {
    const budgetOnly = await build({ ixs: [userSigns(() => getSetComputeUnitLimitInstruction({ units: 50_000 }))], price: 10_000n });
    await refuses(check(budgetOnly.wire, budgetOnly.sponsor, policy, limits), "needs a Tredio instruction");
    const precompile = await build({ ixs: [(k) => ({ programAddress: ED25519, accounts: [{ address: k.user, role: AccountRole.READONLY_SIGNER }], data: Uint8Array.from([0, 0]) })] });
    await refuses(check(precompile.wire, precompile.sponsor, policy, limits), "needs a Tredio instruction");
    const ataOnly = await build({ ixs: [userSigns(tokenAccount())] });
    await refuses(check(ataOnly.wire, ataOnly.sponsor, policy, limits), "needs a Tredio instruction");
    const memoOnly = await build({ ixs: [(k) => ({ programAddress: MEMO, accounts: [{ address: k.user, role: AccountRole.READONLY_SIGNER }], data: new TextEncoder().encode("hello") })] });
    await refuses(check(memoOnly.wire, memoOnly.sponsor, policy, limits), "needs a Tredio instruction");
  });
  test("a token account only for a withdrawal: beside an owner call, once a transaction, for Tredio's USDC named in full", async () => {
    for (const passkey of [false, true]) {
      const t = await build({ ixs: [tokenAccount(), ownerRequest(passkey)] });
      expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual([ATA, passkey ? "ownerCallPasskey" : "ownerCall"]);
    }
    let t = await build({ ixs: [tokenAccount(OTHER_MINT), ownerRequest(false)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "only for Tredio's USDC");
    t = await build({ ixs: [tokenAccount(), tokenAccount(), ownerRequest(false)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "at most one token account");
    t = await build({ ixs: [tokenAccount(), data(tredio.DEPOSIT_DISCRIMINATOR)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "is sponsored only beside ownerCall or ownerCallPasskey");
    // The mint behind a lookup table's index is not read here, so it is refused.
    t = await build({ ixs: [tokenAccount(), ownerRequest(false)], table: TABLE, tableHolds: [USDC] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "named in full");
    // Without a configured mint no token account is sponsored.
    t = await build({ ixs: [tokenAccount(), ownerRequest(false)] });
    await refuses(check(t.wire, t.sponsor, policyFor({ tredio: PROGRAM, faucet: FAUCET }), limits), "only for Tredio's USDC");
  });

  test("a token account only as the destination the withdrawal beside it names: never beside another owner request, or for another address", async () => {
    for (const passkey of [false, true]) {
      // Beside a request that withdraws nothing (here a revocation), the account's owner could open token accounts on the sponsor's rent and close them for it.
      let t = await build({ ixs: [tokenAccount(), ownerRequest(passkey, "RevokeSession")] });
      await refuses(check(t.wire, t.sponsor, policy, limits), "only as the destination of a withdrawal");
      // A withdrawal elsewhere does not cover a token account it does not pay into.
      t = await build({ ixs: [tokenAccount(), ownerRequest(passkey, "Withdraw", OTHER_MINT)] });
      await refuses(check(t.wire, t.sponsor, policy, limits), "only as the destination of a withdrawal");
      // Placeholder bytes that are not an owner request at all.
      t = await build({ ixs: [tokenAccount(), data(passkey ? tredio.OWNER_CALL_PASSKEY_DISCRIMINATOR : tredio.OWNER_CALL_DISCRIMINATOR)] });
      await refuses(check(t.wire, t.sponsor, policy, limits), "only as the destination of a withdrawal");
    }
  });
  test("the most a transaction's fees can cost: its signatures and the priority fee at its compute limit", async () => {
    let t = await build({ price: 10_000n, units: 100_000 });
    // Two signatures (sponsor and user) and 10,000 micro-lamports for 100,000 units.
    expect((await check(t.wire, t.sponsor, policy, limits)).maxFee).toBe(2 * 5_000 + 1_000);
    // Without a limit instruction, the runtime's default of 200,000 units an instruction.
    t = await build({ price: 10_000n });
    expect((await check(t.wire, t.sponsor, policy, limits)).maxFee).toBe(2 * 5_000 + 4_000);
  });
  test("a coin opens with the sponsor's rent only beside a buy the person signs", async () => {
    let t = await build({ ixs: [data(tredio.CREATE_CURVE_DISCRIMINATOR)] });
    await refuses(check(t.wire, t.sponsor, policy, limits), "beside buyCoin");
    t = await build({ ixs: [data(tredio.CREATE_CURVE_DISCRIMINATOR), data(tredio.BUY_COIN_DISCRIMINATOR)] });
    expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(["createCurve", "buyCoin"]);
  });
  test("a memo only beside a deposit, which it names the purpose of", async () => {
    const memo = "tredio-signals:7VKmLeader:91E8Buyer";
    let t = await build({ ixs: [data(tredio.DEPOSIT_DISCRIMINATOR)], memo });
    expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(["deposit", MEMO]);
    t = await build({ ixs: [data(tredio.PLACE_DISCRIMINATOR)], memo });
    await refuses(check(t.wire, t.sponsor, policy, limits), "beside deposit");
    t = await build({ program: FAUCET, ixs: [data(faucet.DRIP_DISCRIMINATOR)], memo });
    await refuses(check(t.wire, t.sponsor, policy, limits), "beside deposit");
  });
  test("Tredio's lookup table, and no other", async () => {
    let t = await build({ table: TABLE });
    expect((await check(t.wire, t.sponsor, policy, limits)).signer).toBe(t.user);
    t = await build({ table: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address });
    await refuses(check(t.wire, t.sponsor, policy, limits), "lookup table");
  });
  test("a sliding window counts and forgets", () => {
    let now = 0;
    const w = new Window(1000, () => now);
    w.add("a", 3);
    expect(w.sum("a")).toBe(3);
    now = 1500;
    expect(w.sum("a")).toBe(0);
  });
  test("a window keeps only keys with live events: reading stores nothing, and expired keys are dropped", () => {
    let now = 0;
    const w = new Window(1000, () => now);
    for (let i = 0; i < 1_000; i++) expect(w.sum(`unknown-${i}`)).toBe(0);
    expect(w.size).toBe(0);
    w.add("a");
    w.add("b", 2);
    expect(w.size).toBe(2);
    now = 1500;
    // "a" is dropped when read; "b", never read again, goes in the next sweep.
    expect(w.sum("a")).toBe(0);
    expect(w.size).toBe(1);
    w.add("c");
    expect(w.size).toBe(1);
    expect(w.sum("c")).toBe(1);
  });
});

describe("where the sponsor's own address may stand", () => {
  // The app's instructions, built with the generated clients: the sponsor is a noop signer, as in
  // frontend/src/lib/solana/tx.ts, and the user signs the transaction after it is compiled.
  const noop = createNoopSigner;
  const ACCOUNT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
  const POSITION = "GHtQ8TY7Ce7c8zVVULBiRB4mm8zHXtAgS7vP7d1uYx3n" as Address;
  const SOURCE = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1" as Address;
  const deposit = (by: "user" | "sponsor"): Make => (k) => tredio.getDepositInstructionAsync({ account: ACCOUNT, source: SOURCE, depositor: noop(k[by]), amount: 1_000_000n });
  const drip = (wallet: "user" | "sponsor"): Make => (k) => faucet.getDripInstructionAsync({ wallet: noop(k[wallet]), payer: noop(k.sponsor), amount: 1_000_000n });
  const requestOpen = (signer: "user" | "sponsor"): Make => (k) =>
    tredio.getRequestOpenInstructionAsync({ registry: CONFIG, account: ACCOUNT, position: POSITION, signer: noop(k[signer]), payer: noop(k.sponsor), trendNumber: 1, slot: 0, isLong: true, margin: 1_000_000n, leverageBps: 20_000, acceptableIndex: 50_000_000n });
  /** The app's `signedBy`: an extra signer after the instruction's own accounts. */
  const plusSigner = (make: Make, who: "user" | "sponsor"): Make => async (k) => {
    const ix = await make(k);
    return { ...ix, accounts: [...(ix.accounts ?? []), { address: k[who], role: AccountRole.READONLY_SIGNER }] };
  };
  const closePosition: Make = (k) => tredio.getClosePositionInstruction({ series: CONFIG, position: POSITION, rentPayer: k.sponsor });
  const signsMemo = (who: "user" | "sponsor"): Make => (k) => ({ programAddress: MEMO, accounts: [{ address: k[who], role: AccountRole.READONLY_SIGNER }], data: new TextEncoder().encode("tredio-signals:leader:buyer") });

  test("the IDL's rent payers: opening an account, a perp request, a faucet draw, minting sets, a withdrawal's token account", async () => {
    const cases: Array<[Make[], string[]]> = [
      [[(k) => tredio.getOpenWalletAccountInstructionAsync({ wallet: noop(k.user), payer: noop(k.sponsor), ticketExpires: 1_800_000_000n })], ["openWalletAccount"]],
      [[requestOpen("user")], ["requestOpen"]],
      [[drip("user"), deposit("user")], ["drip", "deposit"]],
      [[(k) => tredio.getMintSetsInstructionAsync({ registry: CONFIG, series: CONFIG, account: ACCOUNT, position: POSITION, signer: noop(k.user), payer: noop(k.sponsor), amount: 1_000_000n })], ["mintSets"]],
      [[tokenAccount(), async (k) => tredio.getOwnerCallInstructionAsync({ account: ACCOUNT, signer: noop(k.user), destination: await userAta(k.user), action: { __kind: "Withdraw", amount: 1_000_000n, destination: await userAta(k.user) } })], [ATA, "ownerCall"]],
    ];
    for (const [ixs, names] of cases) {
      const t = await build({ ixs });
      expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(names);
    }
  });

  test("never where its signature would act for it: a deposit's depositor, a drip's wallet, a perp request's signer, an account's owner, a memo's signer", async () => {
    const cases: Array<[Make[], string]> = [
      [[userSigns(deposit("sponsor"))], "cannot be deposit's depositor"],
      [[drip("sponsor"), deposit("user")], "cannot be drip's wallet"],
      [[userSigns(requestOpen("sponsor"))], "cannot be request_open's signer"],
      [[(k) => tredio.getOpenWalletAccountInstructionAsync({ wallet: noop(k.sponsor), payer: noop(k.sponsor), ticketExpires: 1_800_000_000n }), signsMemo("user"), deposit("user")], "cannot be open_wallet_account's wallet"],
      [[deposit("user"), signsMemo("sponsor")], "cannot be a memo's signer"],
      [[async (k) => getCreateAssociatedTokenIdempotentInstructionAsync({ payer: noop(k.sponsor), owner: k.sponsor, mint: USDC }), (k) => tredio.getOwnerCallInstructionAsync({ account: ACCOUNT, signer: noop(k.user), action: { __kind: "RevokeSession", session: k.user } })], "cannot be a token account's owner"],
      // Past the IDL's accounts, the app adds only the person's key; never the sponsor's.
      [[plusSigner(requestOpen("user"), "sponsor")], "cannot be an extra account of request_open"],
      [[(k) => ({ programAddress: ED25519, accounts: [{ address: k.sponsor, role: AccountRole.READONLY }], data: Uint8Array.from([0, 0]) }), deposit("user")], "cannot be account 0 of the Ed25519 precompile"],
      [[(k) => ({ ...getSetComputeUnitLimitInstruction({ units: 50_000 }), accounts: [{ address: k.sponsor, role: AccountRole.READONLY }] }), deposit("user")], "cannot be account 0 of the compute budget program"],
    ];
    for (const [ixs, reason] of cases) {
      const t = await build({ ixs });
      await refuses(check(t.wire, t.sponsor, policy, limits), reason);
    }
  });

  test("a place that takes the weakest maker seat names that seat's owner after its own accounts: sponsored for the placer, never with the sponsor there or read from a table", async () => {
    const OWNER = "FLmgpNmij9jAGNDzSGZnK7nCTqBwdZqNtBJkBMwiufu5" as Address;
    const OWNER_POSITION = "DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc" as Address;
    const place = (owner: "named" | "sponsor"): Make => async (k) => {
      const ix = await tredio.getPlaceInstructionAsync({ registry: CONFIG, series: CONFIG, market: SOURCE, account: ACCOUNT, position: POSITION, signer: noop(k.user), payer: noop(k.sponsor), side: 0, dir: 0, tick: 450, size: 1_000_000n, tif: 0, maxFills: 40 });
      return withRemainingAccounts(ix, [
        { address: owner === "named" ? OWNER : k.sponsor, role: AccountRole.WRITABLE },
        { address: OWNER_POSITION, role: AccountRole.WRITABLE },
      ]);
    };
    const t = await build({ ixs: [place("named")] });
    const c = await check(t.wire, t.sponsor, policy, limits);
    expect(c.instructions).toEqual(["place"]);
    expect(c.acts).toEqual([{ kind: "named", account: ACCOUNT }]);
    const s = await build({ ixs: [place("sponsor")] });
    await refuses(check(s.wire, s.sponsor, policy, limits), "cannot be an extra account of place");
    const tabled = await build({ ixs: [place("named")], table: TABLE, tableHolds: [OWNER] });
    await refuses(check(tabled.wire, tabled.sponsor, policy, limits), "an extra account of place signs, so it must be named in full");
  });

  test("a lookup table cannot stand in for a signer, the sponsor included", async () => {
    // The deployment's table names the token program, so a deposit reads it from the table (slot 5).
    // Edited by hand, the deposit's depositor (slot 4) reads that table entry instead of the user's key:
    // were the entry the sponsor's address, the sponsor could not see it here. Such an account is never
    // a signer (Solana's signers are the first static keys, and a table's entries come after them all)
    // and the runtime refuses an address named twice, so the transaction could never move the sponsor's
    // tokens; it is refused anyway, because a slot that signs must be named in full.
    const readFromTable = (slot: number) => (m: Compiled): Compiled => {
      if (!("instructions" in m)) throw new Error("expected a version 0 message");
      const ix = m.instructions.find((i) => m.staticAccounts[i.programAddressIndex] === PROGRAM)!;
      const indices = [...ix.accountIndices!];
      expect(indices[5]).toBe(m.staticAccounts.length);
      indices[slot] = m.staticAccounts.length;
      return { ...m, instructions: m.instructions.map((i) => (i === ix ? { ...i, accountIndices: indices } : i)) };
    };
    let t = await build({ ixs: [deposit("user")], table: TABLE, tableHolds: [TOKEN_PROGRAM_ADDRESS] });
    expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(["deposit"]);
    t = await build({ ixs: [deposit("user")], table: TABLE, tableHolds: [TOKEN_PROGRAM_ADDRESS], edit: readFromTable(4) });
    await refuses(check(t.wire, t.sponsor, policy, limits), "deposit's depositor signs, so it must be named in full");
    // A slot that does not sign (the deposit's trading account) may come from the table.
    t = await build({ ixs: [deposit("user")], table: TABLE, tableHolds: [TOKEN_PROGRAM_ADDRESS], edit: readFromTable(1) });
    expect((await check(t.wire, t.sponsor, policy, limits)).instructions).toEqual(["deposit"]);
  });

  test("the slots come from the programs' IDLs, and an instruction the sponsor pays for that the IDL does not describe stops the service", () => {
    const slots = slotsOf(tredioIdl as Idl);
    const deposit = [...slots.values()].find((s) => s.name === "deposit")!;
    expect(deposit.accounts.map((a) => `${a.name}${a.signer ? "*" : ""}`)).toEqual(["config", "account", "vault", "source", "depositor*", "token_program"]);
    const withRentPayer = [...slots.values()].filter((s) => s.accounts.some((a) => a.name === "payer" || a.name === "rent_payer")).map((s) => s.name);
    expect(withRentPayer).toContain("open_wallet_account");
    expect(withRentPayer).toContain("close_position");
    const withoutDeposit = { instructions: (tredioIdl as Idl).instructions.filter((i) => i.name !== "deposit") };
    expect(() => policyFor({ tredio: PROGRAM, faucet: FAUCET }, { tredio: withoutDeposit, faucet: faucetIdl as Idl })).toThrow("do not describe deposit");
  });
});

describe("budgets and failures", () => {
  // A chain that answers every simulation with a spend of 10,000 lamports and every send at once
  // (or after `delayMs` per call, so requests overlap), or fails the simulation when asked.
  function fakeRpc(fail?: Error, o: { delayMs?: number; simErr?: unknown } = {}) {
    const ok = <T>(v: T) => ({ send: async () => (o.delayMs ? new Promise<T>((r) => setTimeout(() => r(v), o.delayMs)) : v) });
    return {
      getBalance: () => (fail ? { send: async () => Promise.reject(fail) } : ok({ value: 1_000_000_000n })),
      simulateTransaction: () => ok({ value: { err: o.simErr ?? null, logs: [], accounts: [{ lamports: 999_990_000 }] } }),
      sendTransaction: () => ok("5ig"),
    } as never;
  }
  const signedBy = async (sponsorKey: Address, who: Awaited<ReturnType<typeof generateKeyPairSigner>>) => {
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(sponsorKey, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions([{ programAddress: PROGRAM, accounts: [{ address: who.address, role: AccountRole.READONLY_SIGNER }], data: data(tredio.REQUEST_OPEN_DISCRIMINATOR) }], m));
    return getBase64EncodedWireTransaction(await partiallySignTransaction([who.keyPair], compileTransaction(msg)));
  };

  test("requests sent together cannot pass a per-signer limit: what is in flight is held", async () => {
    const sponsorKey = await generateKeyPairSigner();
    // Lamport budgets well above ten holds, so only the transaction count can refuse.
    const own = { ...limits, perSignerPerHour: 3, perSignerPerDay: 100, lamportsPerSignerPerDay: 1e9, lamportsPerHour: 1e9, lamportsPerDay: 1e9 };
    const s = new Sponsor({ rpc: fakeRpc(undefined, { delayMs: 20 }), sponsor: sponsorKey, policy, limits: own });
    const person = await generateKeyPairSigner();
    const wires = await Promise.all(Array.from({ length: 10 }, () => signedBy(sponsorKey.address, person)));
    const results = await Promise.allSettled(wires.map((w) => s.sponsor(w)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason as SponsorError);
    expect(refused).toHaveLength(7);
    for (const e of refused) {
      expect(e.status).toBe(429);
      expect(e.message).toContain("used its free transactions");
    }
    expect((await s.usage(person.address)).lastHour).toBe(3);
    // Each costs 10,000 lamports moved and two signatures.
    expect(s.budgets()).toEqual({ spentLastHour: 60_000, spentLastDay: 60_000, heldLamports: 0 });
  });

  test("the overall budget counts what requests in flight hold, and a failed request gives its hold back", async () => {
    const sponsorKey = await generateKeyPairSigner();
    // Room for two holds in flight, not three.
    const own = { ...limits, lamportsPerSignerPerDay: 1e9, lamportsPerHour: 2 * RENT_HOLD_LAMPORTS, lamportsPerDay: 1e9 };
    const s = new Sponsor({ rpc: fakeRpc(undefined, { delayMs: 50 }), sponsor: sponsorKey, policy, limits: own });
    const people = await Promise.all(Array.from({ length: 3 }, () => generateKeyPairSigner()));
    const wires = await Promise.all(people.map((p) => signedBy(sponsorKey.address, p)));
    const together = await Promise.allSettled(wires.map((w) => s.sponsor(w)));
    expect(together.map((r) => (r.status === "rejected" ? (r.reason as SponsorError).status : 200)).sort()).toEqual([200, 200, 503]);
    expect(s.budgets()).toEqual({ spentLastHour: 40_000, spentLastDay: 40_000, heldLamports: 0 });

    const failing = new Sponsor({ rpc: fakeRpc(undefined, { simErr: { InstructionError: [0, "Custom"] } }), sponsor: sponsorKey, policy, limits: { ...own, lamportsPerHour: RENT_HOLD_LAMPORTS } });
    for (let i = 0; i < 3; i++) await refuses(failing.sponsor(wires[0]!), "the transaction fails");
    expect(failing.budgets()).toEqual({ spentLastHour: 0, spentLastDay: 0, heldLamports: 0 });
    expect((await failing.usage(people[0]!.address)).lastHour).toBe(0);
  });

  test("requests in flight are capped, and more are answered 429", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const s = new Sponsor({ rpc: fakeRpc(undefined, { delayMs: 20 }), sponsor: sponsorKey, policy, limits: { ...limits, lamportsPerHour: 1e9, lamportsPerDay: 1e9 }, maxInFlight: 2 });
    const people = await Promise.all(Array.from({ length: 4 }, () => generateKeyPairSigner()));
    const wires = await Promise.all(people.map((p) => signedBy(sponsorKey.address, p)));
    const results = await Promise.allSettled(wires.map((w) => s.sponsor(w)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    for (const r of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) {
      expect((r.reason as SponsorError).status).toBe(429);
      expect((r.reason as SponsorError).message).toContain("busy");
    }
    // Once they finish, there is room again.
    expect((await s.sponsor(wires[3]!)).signature).toBe("5ig");
  });

  test("a usage read takes only a Solana address and keeps nothing for keys it does not know", async () => {
    const s = new Sponsor({ rpc: fakeRpc(), sponsor: await generateKeyPairSigner(), policy, limits });
    for (const bad of ["x", "not-an-address", "0".repeat(44), `${"1".repeat(31)}O`]) {
      const e = await s.usage(bad).then(
        () => null,
        (x: unknown) => x as SponsorError,
      );
      expect(e?.status).toBe(400);
    }
    for (let i = 0; i < 200; i++) expect((await s.usage((await generateKeyPairSigner()).address)).lastDay).toBe(0);
    expect(s.trackedKeys).toBe(0);
  });

  test("a spend outside sponsored transactions (an x402 settlement) is held, booked or released against the same budgets, within its own tenth of them", async () => {
    // An hour's budget of 200,000 lamports: settlements may use 20,000 of it.
    const s = new Sponsor({ rpc: fakeRpc(), sponsor: await generateKeyPairSigner(), policy, limits: { ...limits, lamportsPerHour: 200_000 } });
    const released = s.reserve(15_000);
    expect(s.budgets().heldLamports).toBe(15_000);
    released.release();
    released.commit(15_000);
    expect(s.budgets()).toEqual({ spentLastHour: 0, spentLastDay: 0, heldLamports: 0 });
    const held = s.reserve(15_000);
    const next = s.reserve(5_000);
    expect(() => s.reserve(1)).toThrow("share for settling payments");
    held.commit(15_000);
    next.commit(5_000);
    expect(s.budgets()).toEqual({ spentLastHour: 20_000, spentLastDay: 20_000, heldLamports: 0 });
    expect(s.groupSpend().x402).toEqual({ lastHour: 20_000, lastDay: 20_000 });
    expect(() => s.reserve(1)).toThrow("share for settling payments");
    // The whole budget still bounds them first when it is the smaller.
    const small = new Sponsor({ rpc: fakeRpc(), sponsor: await generateKeyPairSigner(), policy, limits: { ...limits, lamportsPerHour: 1 } });
    small.reserve(1).commit(1);
    expect(() => small.reserve(1)).toThrow("budget");
  });

  test("a signer with its own limits (the Autopilot executor) goes past the default per-signer budget", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const executor = await generateKeyPairSigner();
    const small = { ...limits, perSignerPerHour: 1, perSignerPerDay: 1 };
    const s = new Sponsor({ rpc: fakeRpc(), sponsor: sponsorKey, policy, limits: small, signerLimits: new Map([[executor.address, { perHour: 100, perDay: 1000, lamportsPerDay: 1e9 }]]) });
    const signed = async (who: Awaited<ReturnType<typeof generateKeyPairSigner>>) => {
      const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(sponsorKey.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions([{ programAddress: PROGRAM, accounts: [{ address: who.address, role: AccountRole.READONLY_SIGNER }], data: data(tredio.REQUEST_OPEN_DISCRIMINATOR) }], m));
      return getBase64EncodedWireTransaction(await partiallySignTransaction([who.keyPair], compileTransaction(msg)));
    };
    for (let i = 0; i < 5; i++) await s.sponsor(await signed(executor));
    expect((await s.usage(executor.address)).lastDay).toBe(5);
    const person = await generateKeyPairSigner();
    await s.sponsor(await signed(person));
    await refuses(s.sponsor(await signed(person)), "used its free transactions");
  });

  test("an RPC failure is logged with its keys redacted and answered as 503", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const sponsorKey = await generateKeyPairSigner();
    const s = new Sponsor({ rpc: fakeRpc(new Error("fetch failed: https://devnet.helius-rpc.com/?api-key=0123456789abcdef")), sponsor: sponsorKey, policy, limits, log: (f, m) => logs.push({ ...f, msg: m }) });
    const user = await generateKeyPairSigner();
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(sponsorKey.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions([{ programAddress: PROGRAM, accounts: [{ address: user.address, role: AccountRole.READONLY_SIGNER }], data: data(tredio.DEPOSIT_DISCRIMINATOR) }], m));
    const wire = getBase64EncodedWireTransaction(await partiallySignTransaction([user.keyPair], compileTransaction(msg)));
    const e = await s.sponsor(wire).then(() => null, (x) => x as SponsorError);
    expect(e?.status).toBe(503);
    expect(e?.message).not.toContain("0123456789abcdef");
    const line = logs.find((l) => l.msg === "could not sponsor");
    expect(line?.status).toBe(503);
    expect(JSON.stringify(line)).not.toContain("0123456789abcdef");
  });

  test("signer limits parse, and a malformed entry is refused", () => {
    const m = parseSignerLimits("AbC:600:10000:2, XyZ:1:2:0.01");
    expect(m.get("AbC")).toEqual({ perHour: 600, perDay: 10_000, lamportsPerDay: 2_000_000_000 });
    expect(m.size).toBe(2);
    expect(() => parseSignerLimits("AbC:600")).toThrow();
    expect(parseSignerLimits(undefined).size).toBe(0);
  });

  test("redaction covers query keys and long path tokens", () => {
    expect(redact("https://devnet.helius-rpc.com/?api-key=secret-123")).toBe("https://devnet.helius-rpc.com/?api-key=...");
    expect(redact("https://x.solana-devnet.quiknode.pro/abcdefghijklmnopqrstuvwxyz0123/")).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
  });
});

describe("a withdrawal's token account is opened on the sponsor's rent once for each account, ever", () => {
  // A chain whose simulations pass (or fail when asked) and whose sends are counted.
  const RENT = 2_039_280;
  /**
   * A chain whose simulations pass (or fail when asked) and whose sends are counted. `opened`: the token
   * account the simulation shows the sponsor creating (its inner instructions), paid from its balance;
   * without it the simulation finds the token account already there.
   */
  const chain = (o: { simErr?: unknown; opened?: { tokenAccount: Address; instruction: number }; landedCost?: number } = {}) => {
    const sent: string[] = [];
    const inner = o.opened ? [{ index: o.opened.instruction, instructions: [{ programId: "11111111111111111111111111111111", program: "system", parsed: { type: "createAccount", info: { newAccount: o.opened.tokenAccount, lamports: String(RENT), space: "165" } } }] }] : [];
    const rpc = {
      getBalance: () => ({ send: async () => ({ value: 1_000_000_000n }) }),
      getMinimumBalanceForRentExemption: () => ({ send: async () => BigInt(RENT) }),
      simulateTransaction: () => ({ send: async () => ({ value: { err: o.simErr ?? null, logs: [], innerInstructions: inner, accounts: [{ lamports: 1_000_000_000 - (o.opened ? RENT : 0) }] } }) }),
      sendTransaction: (wire: string) => ({ send: async () => (sent.push(wire), `sig${sent.length}`) }),
      // What the landed transaction cost the sponsor, as the chain records it (unknown until asked about).
      getTransaction: () => ({ send: async () => (o.landedCost === undefined ? null : { meta: { preBalances: [1_000_000_000n], postBalances: [BigInt(1_000_000_000 - o.landedCost)] } }) }),
    } as never;
    return { rpc, sent };
  };
  const roomy = { ...limits, perSignerPerHour: 100, perSignerPerDay: 100, lamportsPerSignerPerDay: 1e9, lamportsPerHour: 1e9, lamportsPerDay: 1e9 };

  test("the transaction names what it opens: the token account, the wallet it belongs to and the account withdrawing to it", async () => {
    for (const passkey of [false, true]) {
      const t = await build({ ixs: [tokenAccount(), ownerRequest(passkey)] });
      const c = await check(t.wire, t.sponsor, policy, limits);
      expect(c.tokenAccounts).toEqual([{ tokenAccount: await userAta(t.user), owner: t.user, account: CONFIG }]);
      // A withdrawal to a token account that already exists opens nothing (the app leaves the opening out).
      const plain = await build({ ixs: [ownerRequest(passkey)] });
      expect((await check(plain.wire, plain.sponsor, policy, limits)).tokenAccounts).toEqual([]);
    }
  });

  test("the second opening of one token account is refused as unsponsored, so the app's wallet pays; withdrawing to it while it exists still goes through", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const user = await generateKeyPairSigner();
    const ledger = new MemoryTokenAccounts();
    const { rpc, sent } = chain();
    const s = new Sponsor({ rpc, sponsor: sponsorKey, policy, limits: roomy, tokenAccounts: ledger });
    for (const passkey of [false, true]) {
      ledger.claimed.clear();
      const opening = () => build({ sponsorKey, userKey: user, ixs: [tokenAccount(), ownerRequest(passkey)] });
      expect((await s.sponsor((await opening()).wire)).signature).toMatch(/^sig/);
      expect([...ledger.claimed.values()]).toEqual([{ tokenAccount: await userAta(user.address), owner: user.address, account: CONFIG }]);
      // The owner closed it to keep the rent and asks again: refused in words the app reads as "pay it yourself".
      const again = await s.sponsor((await opening()).wire).then(() => null, (e: SponsorError) => e);
      expect(again).toBeInstanceOf(SponsorError);
      expect(again!.status).toBe(400);
      expect(again!.message).toMatch(/already opened this USDC token account once.*is not sponsored$/);
      // A withdrawal without the opening (the token account is there) needs no claim.
      expect((await s.sponsor((await build({ sponsorKey, userKey: user, ixs: [ownerRequest(passkey)] })).wire)).signature).toMatch(/^sig/);
    }
    expect(sent).toHaveLength(4);
  });

  test("a failing transaction claims nothing; without a ledger, or while it cannot answer, nothing is opened on the sponsor's rent", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const ledger = new MemoryTokenAccounts();
    const failing = new Sponsor({ rpc: chain({ simErr: { InstructionError: [1, { Custom: 6000 }] } }).rpc, sponsor: sponsorKey, policy, limits: roomy, tokenAccounts: ledger });
    await refuses(failing.sponsor((await build({ sponsorKey, ixs: [tokenAccount(), ownerRequest(false)] })).wire), "the transaction fails");
    expect(ledger.claimed.size).toBe(0);

    const none = chain();
    const without = new Sponsor({ rpc: none.rpc, sponsor: sponsorKey, policy, limits: roomy });
    const e = await without.sponsor((await build({ sponsorKey, ixs: [tokenAccount(), ownerRequest(true)] })).wire).then(() => null, (x: SponsorError) => x);
    expect(e?.status).toBe(400);
    expect(e?.message).toMatch(/is not sponsored$/);
    // A withdrawal that opens nothing is sponsored as before.
    expect((await without.sponsor((await build({ sponsorKey, ixs: [ownerRequest(true)] })).wire)).signature).toBe("sig1");

    const down = chain();
    const logs: string[] = [];
    const unreachable = { claim: async (_: TokenAccountClaim) => Promise.reject(new Error("fetch failed")) };
    const s = new Sponsor({ rpc: down.rpc, sponsor: sponsorKey, policy, limits: roomy, tokenAccounts: unreachable, log: (_, m) => logs.push(m) });
    const u = await s.sponsor((await build({ sponsorKey, ixs: [tokenAccount(), ownerRequest(false)] })).wire).then(() => null, (x: SponsorError) => x);
    expect(u?.status).toBe(503);
    expect(down.sent).toHaveLength(0);
    expect(logs).toContain("token account ledger did not answer");
    expect(s.budgets().heldLamports).toBe(0);
  });

  test("an opening is booked at the token account's full rent whether the simulation paid it or found the account already there, which its owner may close before the transaction lands (review, round 8)", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const opening = async () => {
      const t = await build({ sponsorKey, ixs: [tokenAccount(), ownerRequest(false)] });
      return { t, at: (await check(t.wire, t.sponsor, policy, limits)).openings[0]! };
    };
    const { t: first, at } = await opening();
    expect(at.tokenAccount).toBe(await userAta(first.user));
    const paid = new Sponsor({ rpc: chain({ opened: at }).rpc, sponsor: sponsorKey, policy, limits: roomy, tokenAccounts: new MemoryTokenAccounts() });
    const { lamports: whenPaid } = await paid.sponsor(first.wire);
    const second = await opening();
    const there = new Sponsor({ rpc: chain().rpc, sponsor: sponsorKey, policy, limits: roomy, tokenAccounts: new MemoryTokenAccounts() });
    const { lamports: whenThere } = await there.sponsor(second.t.wire);
    // The rent once, never twice, and never only the fees.
    expect(whenPaid).toBeGreaterThanOrEqual(RENT);
    expect(whenPaid).toBeLessThan(2 * RENT);
    expect(whenThere).toBe(whenPaid);
  });

  test("once a transaction lands, what it cost on chain is booked when it is more than the simulation showed, and never less (review, round 8)", async () => {
    const sponsorKey = await generateKeyPairSigner();
    // A withdrawal whose destination was there when simulated, closed and opened again on the sponsor's rent before it landed.
    const raced = new Sponsor({ rpc: chain({ landedCost: RENT + 10_000 }).rpc, sponsor: sponsorKey, policy, limits: roomy, reconcileDelaysMs: [0] });
    const t = await build({ sponsorKey, ixs: [ownerRequest(false)] });
    const { lamports } = await raced.sponsor(t.wire);
    expect(lamports).toBeLessThan(RENT);
    await raced.settled();
    expect(raced.budgets().spentLastDay).toBe(RENT + 10_000);
    expect(raced.reconciled).toBe(RENT + 10_000 - lamports);
    expect((await raced.usage(t.user)).lamportsLastDay).toBe(RENT + 10_000);
    // Cheaper on chain than simulated: the booking stands.
    const cheaper = new Sponsor({ rpc: chain({ landedCost: 1 }).rpc, sponsor: sponsorKey, policy, limits: roomy, reconcileDelaysMs: [0] });
    const { lamports: booked } = await cheaper.sponsor((await build({ sponsorKey, ixs: [ownerRequest(false)] })).wire);
    await cheaper.settled();
    expect(cheaper.budgets().spentLastDay).toBe(booked);
    // Not found within the waits: the simulation's booking stands, and the sponsor says so.
    const logs: string[] = [];
    const lost = new Sponsor({ rpc: chain().rpc, sponsor: sponsorKey, policy, limits: roomy, reconcileDelaysMs: [0, 0], log: (_, m) => logs.push(m) });
    await lost.sponsor((await build({ sponsorKey, ixs: [ownerRequest(false)] })).wire);
    await lost.settled();
    expect(logs).toContain("not found to reconcile");
  });

  test("a blockhash the sponsor's node does not know yet is simulated again after a moment, and refused only if it stays unknown", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const flaky = (unknownFor: number) => {
      let sims = 0;
      const rpc = {
        getBalance: () => ({ send: async () => ({ value: 1_000_000_000n }) }),
        simulateTransaction: () => ({ send: async () => ({ value: { err: ++sims <= unknownFor ? "BlockhashNotFound" : null, logs: [], innerInstructions: [], accounts: [{ lamports: 999_990_000 }] } }) }),
        sendTransaction: () => ({ send: async () => "sig" }),
        getTransaction: () => ({ send: async () => null }),
      } as never;
      return { rpc, sims: () => sims };
    };
    const ahead = flaky(1);
    const s = new Sponsor({ rpc: ahead.rpc, sponsor: sponsorKey, policy, limits: roomy, blockhashWaitsMs: [1, 1], reconcileDelaysMs: [] });
    expect((await s.sponsor((await build({ sponsorKey, ixs: [ownerRequest(false)] })).wire)).signature).toBe("sig");
    expect(ahead.sims()).toBe(2);
    const stale = flaky(9);
    const t = new Sponsor({ rpc: stale.rpc, sponsor: sponsorKey, policy, limits: roomy, blockhashWaitsMs: [1, 1], reconcileDelaysMs: [] });
    await refuses(t.sponsor((await build({ sponsorKey, ixs: [ownerRequest(false)] })).wire), "BlockhashNotFound");
    expect(stale.sims()).toBe(3);
  });

  test("the simulation's inner instructions show an opening only as the System program creating or allocating that token account under that instruction", () => {
    const A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    const sys = (type: string, info: Record<string, string>) => ({ programId: "11111111111111111111111111111111", parsed: { type, info } });
    expect(createdIn([{ index: 1, instructions: [sys("createAccount", { newAccount: A })] }], 1, A)).toBe(true);
    expect(createdIn([{ index: 1, instructions: [sys("allocate", { account: A })] }], 1, A)).toBe(true);
    // Under another instruction, for another account, by another program, unparsed, or none at all.
    expect(createdIn([{ index: 0, instructions: [sys("createAccount", { newAccount: A })] }], 1, A)).toBe(false);
    expect(createdIn([{ index: 1, instructions: [sys("createAccount", { newAccount: CONFIG })] }], 1, A)).toBe(false);
    expect(createdIn([{ index: 1, instructions: [{ programId: ATA, parsed: { type: "createAccount", info: { newAccount: A } } }] }], 1, A)).toBe(false);
    expect(createdIn([{ index: 1, instructions: [{ programIdIndex: 3, accounts: [0, 1], data: "11" }] }], 1, A)).toBe(false);
    expect(createdIn([], 1, A)).toBe(false);
    expect(createdIn(undefined, 1, A)).toBe(false);
  });

  test("what the sponsor signs for a claim is the API's message, byte for byte", () => {
    const c = { tokenAccount: "A" as Address, owner: "B" as Address, account: "C" as Address, cluster: "devnet", at: 1, nonce: "ff" };
    expect(tokenAccountClaimMessage(c)).toBe("Tredio sponsor opens a token account\ndevnet\nA\nB\nC\n1\nff");
  });
});

describe("whose allowance a transaction counts against", () => {
  // The sponsor reads who may act for an account on chain (accounts.ts); here a fixed map stands in.
  const noop = createNoopSigner;
  const SOURCE = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1" as Address;
  const POSITION = "GHtQ8TY7Ce7c8zVVULBiRB4mm8zHXtAgS7vP7d1uYx3n" as Address;
  const NOW_MS = 1_800_000_000_000;
  const LIVE = BigInt(NOW_MS / 1000 + 3_600);
  const rpc = {
    getBalance: () => ({ send: async () => ({ value: 10_000_000_000n }) }),
    simulateTransaction: () => ({ send: async () => ({ value: { err: null, logs: [], accounts: [{ lamports: 9_999_990_000 }] } }) }),
    sendTransaction: () => ({ send: async () => "sig" }),
  } as never;
  type Key = Awaited<ReturnType<typeof generateKeyPairSigner>>;
  /** Up to three fresh keys (destructure as many as needed). */
  const keys = async (n: 1 | 2 | 3) => (await Promise.all(Array.from({ length: n }, () => generateKeyPairSigner()))) as [Key, Key, Key];
  const wallet = (w: Address, sessions: Array<[Address, bigint]> = []): AccountView => ({ kind: 0, wallet: w, sessions: sessions.map(([key, expires]) => ({ key, expires })) });
  const passkeyOwned = (sessions: Array<[Address, bigint]>): AccountView => ({ kind: 1, wallet: "11111111111111111111111111111111" as Address, sessions: sessions.map(([key, expires]) => ({ key, expires })) });
  const reader = (accounts: Record<string, AccountView>): AccountReader => ({
    account: async (a) => accounts[a] ?? null,
  });
  /** One transaction the sponsor pays for, every key in `signers` signing, in that order. */
  async function wire(sponsor: Address, signers: Key[], ixs: Instruction[]) {
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(sponsor, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions(ixs, m));
    return getBase64EncodedWireTransaction(await partiallySignTransaction(signers.map((k) => k.keyPair), compileTransaction(msg)));
  }
  const sponsorWith = async (accounts: AccountReader, perHour = 10) => {
    const sponsorKey = await generateKeyPairSigner();
    const s = new Sponsor({ rpc, sponsor: sponsorKey, policy, limits: { ...limits, perSignerPerHour: perHour, perSignerPerDay: perHour, lamportsPerSignerPerDay: 1e9 }, accounts, rereadMs: 5, now: () => NOW_MS });
    return { s, sponsor: sponsorKey.address };
  };
  const deposit = (account: Address, by: Key) => tredio.getDepositInstructionAsync({ account, source: SOURCE, depositor: by, amount: 1_000_000n });

  test("a fresh key's faucet draw into an account it holds no session of is refused; its own account's session draws", async () => {
    const [owner, session, fresh] = await keys(3);
    const A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    const { s, sponsor } = await sponsorWith(reader({ [A]: wallet(owner.address, [[session.address, LIVE]]) }));
    const drawAndDeposit = async (by: Key) => wire(sponsor, [by], [await faucet.getDripInstructionAsync({ wallet: by, payer: noop(sponsor), amount: 1_000_000n }), await deposit(A, by)]);
    await refuses(s.sponsor(await drawAndDeposit(fresh)), "acting for its own Tredio account");
    expect((await s.sponsor(await drawAndDeposit(session))).signature).toBe("sig");
  });

  test("the account pays, not the first signer: throwaway keys signed ahead of the session key share its account's allowance", async () => {
    const [owner, session] = await keys(2);
    const A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    const { s, sponsor } = await sponsorWith(reader({ [A]: wallet(owner.address, [[session.address, LIVE]]) }), 2);
    const withThrowaway = async () => {
      const [throwaway] = await keys(1);
      const ix = await deposit(A, session);
      return wire(sponsor, [throwaway, session], [{ ...ix, accounts: [...ix.accounts, { address: throwaway.address, role: AccountRole.READONLY_SIGNER }] }]);
    };
    await s.sponsor(await withThrowaway());
    await s.sponsor(await withThrowaway());
    const e = await s.sponsor(await withThrowaway()).catch((x: unknown) => x);
    expect((e as SponsorError).status).toBe(429);
  });

  test("a key another account granted a session to is charged to the account its transaction names", async () => {
    const [victimOwner, attackerOwner, session] = await keys(3);
    const V = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    const X = "GHtQ8TY7Ce7c8zVVULBiRB4mm8zHXtAgS7vP7d1uYx3n" as Address;
    // The attacker's account also lists the victim's session key; the attacker spends its own allowance.
    const { s, sponsor } = await sponsorWith(reader({ [V]: wallet(victimOwner.address, [[session.address, LIVE]]), [X]: wallet(attackerOwner.address, [[session.address, LIVE]]) }), 1);
    await s.sponsor(await wire(sponsor, [attackerOwner], [await deposit(X, attackerOwner)]));
    await refuses(s.sponsor(await wire(sponsor, [attackerOwner], [await deposit(X, attackerOwner)])), "used its free transactions");
    // The victim's session still trades on the victim's own allowance.
    expect((await s.sponsor(await wire(sponsor, [session], [await deposit(V, session)]))).signature).toBe("sig");
  });

  test("an expired session or a stranger's wallet acts for no account", async () => {
    const [owner, expired, stranger] = await keys(3);
    const A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    const { s, sponsor } = await sponsorWith(reader({ [A]: wallet(owner.address, [[expired.address, BigInt(NOW_MS / 1000 - 1)]]) }));
    await refuses(s.sponsor(await wire(sponsor, [expired], [await deposit(A, expired)])), "acting for its own Tredio account");
    await refuses(s.sponsor(await wire(sponsor, [stranger], [await deposit(A, stranger)])), "acting for its own Tredio account");
    // A passkey-owned account has no wallet: only its sessions act for it.
    const P = "GHtQ8TY7Ce7c8zVVULBiRB4mm8zHXtAgS7vP7d1uYx3n" as Address;
    const { s: s2, sponsor: sp2 } = await sponsorWith(reader({ [P]: passkeyOwned([]) }));
    await refuses(s2.sponsor(await wire(sp2, [stranger], [await deposit(P, stranger)])), "acting for its own Tredio account");
    // The owner's wallet acts for its account.
    expect((await s.sponsor(await wire(sponsor, [owner], [await deposit(A, owner)]))).signature).toBe("sig");
  });

  test("opening an account counts against the new account, and a passkey request against the account it names", async () => {
    const [newWallet, carrier] = await keys(2);
    const A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    const { s, sponsor } = await sponsorWith(reader({}));
    const open = await tredio.getOpenWalletAccountInstructionAsync({ wallet: newWallet, payer: noop(sponsor), ticketExpires: 1_800_000_000n });
    expect((await s.sponsor(await wire(sponsor, [newWallet], [open]))).signature).toBe("sig");
    // The program checks the passkey's assertion; the key carrying it need not be a session (a renewal after revoking the last one).
    const renew = await tredio.getOwnerCallPasskeyInstructionAsync({ account: A, signer: carrier, auth: new Uint8Array(37), clientJson: new Uint8Array(8), action: { __kind: "RevokeSession", session: carrier.address } });
    expect((await s.sponsor(await wire(sponsor, [carrier], [renew]))).signature).toBe("sig");
  });

  test("a session granted a moment ago is seen: a cached view without it is read again, then once more after a short wait", async () => {
    const [owner, session] = await keys(2);
    const A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    // The sponsor read the account for the grant itself (cached, no session yet); the RPC shows the session only on the third read.
    let reads = 0;
    const lagging: AccountReader = {
      account: async (_a, fresh) => {
        reads++;
        return fresh && reads >= 3 ? wallet(owner.address, [[session.address, LIVE]]) : wallet(owner.address);
      },
    };
    const sponsorKey = await generateKeyPairSigner();
    const s = new Sponsor({ rpc, sponsor: sponsorKey, policy, limits, accounts: lagging, rereadMs: 5, now: () => NOW_MS });
    expect((await s.sponsor(await wire(sponsorKey.address, [session], [await deposit(A, session)]))).signature).toBe("sig");
    expect(reads).toBe(3);
  });

  test("a transaction naming many accounts it does not act for has only the first few read again, so it cannot hold a place for long (review of 2026-12-04)", async () => {
    const [session] = await keys(1);
    let fresh = 0;
    const reader: AccountReader = {
      account: async (_a, isFresh) => {
        if (isFresh) fresh++;
        return null;
      },
    };
    const s = new Sponsor({ rpc, sponsor: await generateKeyPairSigner(), policy, limits, accounts: reader, rereadMs: 1, now: () => NOW_MS });
    const named = await Promise.all(Array.from({ length: 20 }, async () => (await generateKeyPairSigner()).address));
    const acts = named.map((account) => ({ kind: "named" as const, account }));
    expect(await s.actingFor({ acts: acts as never, signers: [session.address] })).toBeNull();
    expect(fresh).toBe(MAX_REREAD_ACCOUNTS * 2);
  });

  test("requests the program has not yet accepted cannot use up another account's allowance while they are in flight", async () => {
    const [owner, session] = await keys(2);
    const V = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    // Simulations that take a while, and fail for a forged passkey request (the program checks the assertion).
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slowRpc = {
      getBalance: () => ({ send: async () => ({ value: 10_000_000_000n }) }),
      simulateTransaction: (wire: string) => ({
        send: async () => {
          // The account's own session signs the real deposit; every other request here is forged.
          const keysOf = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(Buffer.from(wire, "base64")).messageBytes).staticAccounts;
          const forged = !keysOf.includes(session.address);
          if (forged) await gate;
          return { value: { err: forged ? { InstructionError: [0, { Custom: 6000 }] } : null, logs: [], accounts: [{ lamports: 9_999_990_000 }] } };
        },
      }),
      sendTransaction: () => ({ send: async () => "sig" }),
    } as never;
    const sponsorKey = await generateKeyPairSigner();
    // A new account's terms: a few transactions and little SOL a day, so two held requests would use it up.
    const tight = { ...limits, perSignerPerHour: 3, perSignerPerDay: 3, lamportsPerSignerPerDay: 15_000_000 };
    const s = new Sponsor({ rpc: slowRpc, sponsor: sponsorKey, policy, limits: tight, accounts: reader({ [V]: wallet(owner.address, [[session.address, LIVE]]) }), rereadMs: 5, now: () => NOW_MS });
    const forged = async () => {
      const [carrier] = await keys(1);
      const ix = await tredio.getOwnerCallPasskeyInstructionAsync({ account: V, signer: carrier, auth: new Uint8Array(37), clientJson: new Uint8Array(8), action: { __kind: "RevokeSession", session: session.address } });
      return wire(sponsorKey.address, [carrier], [ix]);
    };
    const validWire = await wire(sponsorKey.address, [session], [await deposit(V, session)]);
    const flood = await Promise.all(Array.from({ length: 4 }, () => forged()));
    const pending = flood.map((w) => s.sponsor(w).catch((e: unknown) => e));
    await new Promise((r) => setTimeout(r, 20));
    // While those are in flight, the account's own session still trades.
    expect((await s.sponsor(validWire)).signature).toBe("sig");
    release();
    for (const e of await Promise.all(pending)) expect((e as SponsorError).message).toContain("the transaction fails");
  });

  test("closing a position is not sponsored, with its rent coming back to the sponsor or anyone else: the keeper closes empty positions (review, round 8)", async () => {
    const [owner, session] = await keys(2);
    const A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" as Address;
    const { s, sponsor } = await sponsorWith(reader({ [A]: wallet(owner.address, [[session.address, LIVE]]) }));
    const close = (rentPayer: Address) => {
      const ix = tredio.getClosePositionInstruction({ series: CONFIG, position: POSITION, rentPayer });
      return { ...ix, accounts: [...ix.accounts, { address: session.address, role: AccountRole.READONLY_SIGNER }] };
    };
    // Beside the account's own deposit, so the transaction acts for an account the session may act for.
    await refuses(s.sponsor(await wire(sponsor, [session], [await deposit(A, session), close(sponsor)])), "cannot be close_position's rent_payer");
    await refuses(s.sponsor(await wire(sponsor, [session], [await deposit(A, session), close(owner.address)])), "is not sponsored");
  });
});

describe("the x402 facilitator settles only Tredio's own payments", () => {
  const o = { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", payTo: "TREASURY", asset: "USDC", perMinute: 10, maxMicroLamportsPerCu: 200_000n, minAmount: 1_000n };
  test("the right scheme, network, recipient and asset pass; anything else is refused", () => {
    const ok = { scheme: "exact", network: o.network, payTo: "TREASURY", asset: "USDC", amount: "10000" };
    expect(allowedRequirements(ok, o)).toBeNull();
    expect(allowedRequirements({ ...ok, payTo: "SOMEONE" }, o)).toContain("treasury");
    expect(allowedRequirements({ ...ok, asset: "OTHER" }, o)).toContain("USDC");
    expect(allowedRequirements({ ...ok, network: "solana:other" }, o)).toContain("settled here");
    expect(allowedRequirements(undefined, o)).toContain("missing");
  });
  test("a payment below the floor is refused, whichever amount field names it", () => {
    const ok = { scheme: "exact", network: o.network, payTo: "TREASURY", asset: "USDC" };
    expect(allowedRequirements({ ...ok, amount: "1000" }, o)).toBeNull();
    expect(allowedRequirements({ ...ok, maxAmountRequired: "1000" }, o)).toBeNull();
    expect(allowedRequirements({ ...ok, amount: "999" }, o)).toContain("at least 1000");
    expect(allowedRequirements({ ...ok, amount: "1" }, o)).toContain("at least 1000");
    expect(allowedRequirements({ ...ok, maxAmountRequired: "999" }, o)).toContain("at least 1000");
    expect(allowedRequirements({ ...ok, amount: "5000", maxAmountRequired: "1" }, o)).toContain("at least 1000");
    expect(allowedRequirements({ ...ok, amount: "1e9" }, o)).toContain("whole number");
    expect(allowedRequirements({ ...ok, amount: 5000 }, o)).toContain("whole number");
    expect(allowedRequirements(ok, o)).toContain("missing the payment amount");
  });

  // A payment as the x402 client makes it: compute limit, compute price, a USDC transfer the payer signs.
  async function payment(p: { feePayer: Address; units?: number | null; price?: bigint | null; extra?: Instruction[]; amount?: bigint }) {
    const payer = await generateKeyPairSigner();
    const [source] = await findAssociatedTokenPda({ owner: payer.address, mint: USDC, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    const [destination] = await findAssociatedTokenPda({ owner: CONFIG, mint: USDC, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    const ixs: Instruction[] = [
      ...(p.units === null ? [] : [getSetComputeUnitLimitInstruction({ units: p.units ?? 20_000 })]),
      ...(p.price === null ? [] : [getSetComputeUnitPriceInstruction({ microLamports: p.price ?? 1n })]),
      ...(p.extra ?? []),
      getTransferCheckedInstruction({ source, mint: USDC, destination, authority: payer, amount: p.amount ?? 10_000n, decimals: 6 }),
    ];
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(p.feePayer, m), (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m), (m) => appendTransactionMessageInstructions(ixs, m));
    const transaction = getBase64EncodedWireTransaction(await partiallySignTransaction([payer.keyPair], compileTransaction(msg)));
    const requirements = { scheme: "exact", network: o.network, payTo: CONFIG, asset: USDC, amount: String(p.amount ?? 10_000n), maxTimeoutSeconds: 60, extra: { feePayer: p.feePayer } };
    return { paymentPayload: { x402Version: 2, accepted: requirements, payload: { transaction } }, paymentRequirements: requirements };
  }

  test("a payment's compute limit and price are bounded, and its worst-case fee is what the sponsor holds", async () => {
    const feePayer = (await generateKeyPairSigner()).address;
    // Two signatures, and 1 micro-lamport for 20,000 units rounds up to 1 lamport.
    expect(paymentCost((await payment({ feePayer })).paymentPayload, o)).toEqual({ lamports: 10_001 });
    expect(paymentCost((await payment({ feePayer, units: X402_MAX_COMPUTE_UNITS, price: 200_000n })).paymentPayload, o)).toEqual({ lamports: 10_000 + 20_000 });
    const reason = async (p: Parameters<typeof payment>[0]) => {
      const r = paymentCost((await payment(p)).paymentPayload, o);
      return "reason" in r ? r.reason : null;
    };
    expect(await reason({ feePayer, price: 200_001n })).toContain("compute price above");
    expect(await reason({ feePayer, price: 5_000_000n, units: 400_000 })).toContain("above");
    expect(await reason({ feePayer, units: X402_MAX_COMPUTE_UNITS + 1 })).toContain("compute unit limit above");
    expect(await reason({ feePayer, units: null })).toContain("must set its compute unit limit and price");
    expect(await reason({ feePayer, price: null })).toContain("must set its compute unit limit and price");
    expect(await reason({ feePayer, extra: [getSetComputeUnitPriceInstruction({ microLamports: 2n })] })).toContain("once each");
    expect(await reason({ feePayer, extra: [{ programAddress: COMPUTE_BUDGET, data: Uint8Array.from([1, 0, 0, 1, 0]) }] })).toContain("nothing else of the compute budget");
    // The sponsor's address in any instruction (here a memo it would sign) is refused before the library sees it.
    expect(await reason({ feePayer, extra: [{ programAddress: MEMO, accounts: [{ address: feePayer, role: AccountRole.READONLY_SIGNER }], data: new TextEncoder().encode("paid") }] })).toBe("the fee payer may not appear in the payment's instructions");
    expect(await reason({ feePayer, extra: [{ programAddress: MEMO, data: new TextEncoder().encode("paid") }] })).toBeNull();
    const ok = (await payment({ feePayer })).paymentPayload;
    expect(paymentCost({ ...ok, x402Version: 1 }, o)).toEqual({ reason: "only x402 version 2 payments are settled here" });
    expect(paymentCost({ ...ok, payload: {} }, o)).toEqual({ reason: "the payment carries no transaction" });
    expect(paymentCost({ ...ok, payload: { transaction: "bm90IGEgdHg=" } }, o)).toEqual({ reason: "the payment's transaction cannot be decoded" });
    expect(paymentCost(undefined, o)).toEqual({ reason: "missing payment payload" });
  });

  test("the routes refuse such payments before the facilitator, and settle nothing once the sponsor's budget is spent", async () => {
    const sponsorKey = await generateKeyPairSigner();
    const s = new Sponsor({ rpc: {} as never, sponsor: sponsorKey, policy, limits: { ...limits, lamportsPerHour: 50_000 } });
    const x = x402Routes("http://127.0.0.1:9", sponsorKey, s, { ...o, payTo: CONFIG, asset: USDC }, () => {});
    const post = async (path: string, body: unknown) => {
      const r = await x.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as { isValid?: boolean; success?: boolean; errorReason?: string; transaction?: string } };
    };
    for (const p of [{ price: 1_000_000n }, { units: 400_000 }, { amount: 999n }]) {
      for (const path of ["/verify", "/settle"]) {
        const r = await post(path, await payment({ feePayer: sponsorKey.address, ...p }));
        expect(r.status).toBe(400);
        expect(r.body.isValid === false && r.body.success === false).toBe(true);
      }
    }
    expect(x.stats.refused).toBe(6);
    expect(s.budgets()).toEqual({ spentLastHour: 0, spentLastDay: 0, heldLamports: 0 });

    // The scheme is registered for x402 version 2 on the deployment's network, the sponsor paying fees
    // (the backend's facilitator client finds it here).
    const supported = (await (await x.app.request("/supported")).json()) as { kinds: Array<{ x402Version: number; scheme: string; network: string; extra?: { feePayer?: string } }> };
    expect(supported.kinds).toEqual([expect.objectContaining({ x402Version: 2, scheme: "exact", network: o.network, extra: expect.objectContaining({ feePayer: sponsorKey.address }) })]);

    // A settlement the library refuses before sending anything (no fee payer named) gives its hold back.
    const unsent = await payment({ feePayer: sponsorKey.address });
    const r = await post("/settle", { ...unsent, paymentRequirements: { ...unsent.paymentRequirements, extra: {} } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(expect.objectContaining({ success: false, transaction: "", errorReason: "invalid_exact_svm_payload_missing_fee_payer" }));
    expect(s.budgets()).toEqual({ spentLastHour: 0, spentLastDay: 0, heldLamports: 0 });

    // Payments that do not verify never take the minute's settlements (review of 2026-12-04): with room
    // for two a minute, three such settles in a row are each refused on their own, none as busy.
    const capped = x402Routes("http://127.0.0.1:9", sponsorKey, s, { ...o, payTo: CONFIG, asset: USDC, perMinute: 2 }, () => {});
    for (let i = 0; i < 3; i++) {
      const res = await capped.app.request("/settle", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...unsent, paymentRequirements: { ...unsent.paymentRequirements, extra: {} } }) });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { errorReason?: string }).errorReason).toBe("invalid_exact_svm_payload_missing_fee_payer");
    }
    expect(s.budgets()).toEqual({ spentLastHour: 0, spentLastDay: 0, heldLamports: 0 });

    // Once the hourly budget is spent (here by sponsored transactions), settlements are refused with 503.
    s.reserve(50_000).commit(50_000);
    const spent = await post("/settle", await payment({ feePayer: sponsorKey.address }));
    expect(spent.status).toBe(503);
    expect(spent.body.errorReason).toContain("budget");
  });
});
