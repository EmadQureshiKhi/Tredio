import { describe, expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { p256 } from "@noble/curves/nist.js";
import { type Address, getAddressEncoder } from "@solana/kit";
import { tredio, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk/browser";
import { describeError } from "../src/lib/account/errors";
import { addressed, destinationAta, ownerActions, ownerChallenge, passkeyOwnerCall, usdcAccountOf } from "../src/lib/account/owner";
import { SponsorError } from "../src/lib/solana/sponsor";
import { underRpId } from "../src/lib/account/passkeys";
import { roomFor } from "../src/lib/account/service";
import { candidatePasskeys, compactLowS } from "../src/lib/account/webauthn";
import { base64Encode, concatBytes, utf8 } from "../src/lib/solana/encoding";
import { failureOf, programErrorName } from "../src/lib/solana/errors";
import { eventsNamed, eventsOf } from "../src/lib/solana/events";
import { FIRST_INSTRUCTION } from "../src/lib/solana/tx";
import { DEPLOYMENT } from "../src/lib/config";

const addr = (a: string) => Uint8Array.from(getAddressEncoder().encode(a as Address));
const le = (v: bigint, n: number) => Uint8Array.from({ length: n }, (_, i) => Number((v >> BigInt(8 * i)) & 255n));
const ACCOUNT = "9A689tQnGpDbEYxunvBokJuKoe1VN5zQULkGkhNYwgLY" as Address;
const SESSION = "5SoKEUZBNTdg9eBC7WeokysGj3WTHyV7KZG6iLCdv5CM" as Address;

describe("owner requests", () => {
  test("the passkey's challenge is SHA-256 of the domain, program, account, nonce and the action's bytes (account.rs)", () => {
    const grant = ownerActions.grant(SESSION, 1_800_000_000, 0xff, 500_000_000n);
    // Borsh of GrantSession: variant 0, then the grant's fields in order.
    const body = concatBytes(Uint8Array.of(0), addr(SESSION), le(1_800_000_000n, 8), le(0xffn, 4), le(500_000_000n, 8));
    const expected = sha256(concatBytes(utf8("tredio/owner/v1"), addr(TREDIO_PROGRAM_ADDRESS), addr(ACCOUNT), le(3n, 8), body));
    expect(Buffer.from(ownerChallenge(ACCOUNT, 3n, grant)).toString("hex")).toBe(Buffer.from(expected).toString("hex"));
    // Revoking and withdrawing are variants 1 and 2.
    const revoke = sha256(concatBytes(utf8("tredio/owner/v1"), addr(TREDIO_PROGRAM_ADDRESS), addr(ACCOUNT), le(0n, 8), Uint8Array.of(1), addr(SESSION)));
    expect(Buffer.from(ownerChallenge(ACCOUNT, 0n, ownerActions.revoke(SESSION))).toString("hex")).toBe(Buffer.from(revoke).toString("hex"));
    // A withdrawal names its destination token account, so the passkey's signature covers it.
    const withdraw = sha256(concatBytes(utf8("tredio/owner/v1"), addr(TREDIO_PROGRAM_ADDRESS), addr(ACCOUNT), le(1n, 8), Uint8Array.of(2), le(5_000_000n, 8), addr(SESSION)));
    expect(Buffer.from(ownerChallenge(ACCOUNT, 1n, { __kind: "Withdraw", amount: 5_000_000n, destination: SESSION })).toString("hex")).toBe(Buffer.from(withdraw).toString("hex"));
  });

  test("a withdrawal is addressed to the destination wallet's USDC account before anyone signs", async () => {
    const action = await addressed(ownerActions.withdraw(5_000_000n), SESSION);
    expect(action).toEqual({ __kind: "Withdraw", amount: 5_000_000n, destination: await usdcAccountOf(SESSION) });
    expect(await addressed(ownerActions.revoke(SESSION), null)).toEqual(ownerActions.revoke(SESSION));
    await expect(addressed(ownerActions.withdraw(1n), null)).rejects.toThrow(/destination/);
  });

  test("a withdrawal opens its destination's USDC account only when it is missing, since the sponsor opens each one once ever", async () => {
    const payer = { address: ACCOUNT, signTransactions: async () => [] } as never;
    const action = await addressed(ownerActions.withdraw(5_000_000n), SESSION);
    const asked: string[] = [];
    const present = (yes: boolean) => async (a: Address) => (asked.push(a), yes);
    const opening = await destinationAta(action, payer, SESSION, present(false));
    expect(opening).toHaveLength(1);
    expect(opening[0]!.programAddress).toBe("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as Address);
    expect(opening[0]!.accounts![1]!.address).toBe(await usdcAccountOf(SESSION));
    expect(await destinationAta(action, payer, SESSION, present(true))).toEqual([]);
    expect(asked).toEqual([await usdcAccountOf(SESSION), await usdcAccountOf(SESSION)]);
    // Nothing but a withdrawal opens one, and nothing is read for it.
    expect(await destinationAta(ownerActions.revoke(SESSION), payer, SESSION, present(false))).toEqual([]);
    expect(asked).toHaveLength(2);
  });

  test("the sponsor's refusal to open a token account again tells a passkey owner what to do", () => {
    const again = new SponsorError("the sponsor already opened this USDC token account once for this account, so opening it again is not sponsored", 400);
    expect(again.notSponsored).toBe(true);
    expect(describeError(again)).toContain("already opened that wallet's USDC account once");
  });

  test("a passkey request puts the secp256r1 check right before the call, pointing at the call's final index and its auth bytes", async () => {
    const auth = new Uint8Array(37).fill(7);
    const client = utf8('{"type":"webauthn.get","challenge":"x"}');
    const passkey = Uint8Array.from([2, ...new Uint8Array(32).fill(9)]);
    const signer = { address: SESSION, signTransactions: async () => [] } as never;
    const ixs = await passkeyOwnerCall({ account: ACCOUNT, passkey, assertion: { credentialId: "c", authenticatorData: auth, clientDataJson: client, signature: new Uint8Array(64), prf: { session: null, private: null }, signed: { hash: new Uint8Array(32), der: new Uint8Array() } }, signer, payer: signer, action: ownerActions.revoke(SESSION), at: 2 });
    expect(ixs.map((i) => i.programAddress)).toEqual(["Secp256r1SigVerify1111111111111111111111111", DEPLOYMENT.programs.tredio] as never);
    const verify = ixs[0]!.data!;
    const u16 = (o: number) => verify[o]! | (verify[o + 1]! << 8);
    // offsets: message offset 12, length = auth + SHA-256(client data), instruction index = first + 2 + 1.
    // Header: count, padding, then signature offset and index, key offset and index, message offset, length and instruction index.
    expect(u16(10)).toBe(12);
    expect(u16(12)).toBe(37 + 32);
    expect(u16(14)).toBe(FIRST_INSTRUCTION + 3);
    const data = tredio.getOwnerCallPasskeyInstructionDataDecoder().decode(ixs[1]!.data!);
    expect(Buffer.from(Uint8Array.from(data.auth)).toString("hex")).toBe(Buffer.from(concatBytes(auth, sha256(client))).toString("hex"));
  });
});

describe("passkeys", () => {
  test("signatures go low-S for the precompile, and the signer's key is among the two recovered", () => {
    const secret = p256.utils.randomSecretKey();
    const hash = sha256(utf8("tredio"));
    const sig = p256.sign(hash, secret, { prehash: false, lowS: false, format: "der" });
    const compact = compactLowS(sig);
    const s = BigInt(`0x${Buffer.from(compact.slice(32)).toString("hex")}`);
    expect(s <= p256.Point.CURVE().n / 2n).toBe(true);
    const mine = Buffer.from(p256.getPublicKey(secret, true)).toString("hex");
    const found = candidatePasskeys({ signed: { hash, der: sig } } as never).map((k) => Buffer.from(k).toString("hex"));
    expect(found).toContain(mine);
  });

  test("they are offered only on pages under the relying party the program names", () => {
    expect(underRpId("tredio.bid", "tredio.bid")).toBe(true);
    expect(underRpId("app.tredio.bid", "tredio.bid")).toBe(true);
    expect(underRpId("localhost", "tredio.bid")).toBe(false);
    expect(underRpId("eviltredio.bid", "tredio.bid")).toBe(false);
  });
});

describe("session slots", () => {
  const empty = "11111111111111111111111111111111";
  const session = (key: string, expires: number) => ({ key, expires: BigInt(expires), allowed: 255, dailyCap: 0n, spent: 0n, day: 0n }) as never;
  test("a grant takes a free or expired slot; a full account revokes the session that ends soonest", () => {
    expect(roomFor({ sessions: [session("A", 500), session(empty, 0), session("B", 900), session("C", 700)] }, 100)).toEqual([]);
    expect(roomFor({ sessions: [session("A", 500), session("D", 50), session("B", 900), session("C", 700)] }, 100)).toEqual([]);
    expect(roomFor({ sessions: [session("A", 500), session("D", 300), session("B", 900), session("C", 700)] }, 100)).toEqual(["D"] as never);
    // Renewing a key the account already holds needs no room.
    expect(roomFor({ sessions: [session("A", 500), session("D", 300), session("B", 900), session("C", 700)] }, 100, "B")).toEqual([]);
  });
});

describe("program outcomes", () => {
  test("events are read from the Tredio program's own log lines only", () => {
    const trade = tredio.getTradeEventEncoder().encode({ series: 7n, side: 0, takerDir: 0, makerSeq: 3n, maker: SESSION, taker: ACCOUNT, tick: 450, size: 1_000_000n, usdc: 450_000n, fee: 900n });
    const line = `Program data: ${base64Encode(Uint8Array.from(trade))}`;
    const p = DEPLOYMENT.programs.tredio;
    const logs = [`Program ${p} invoke [1]`, "Program log: Instruction: Place", line, `Program ${p} consumed 1000 of 200000 compute units`, `Program ${p} success`, "Program Other111 invoke [1]", line, "Program Other111 success"];
    const events = eventsOf(logs);
    expect(events.map((e) => e.name)).toEqual(["Trade"]);
    expect(eventsNamed(events, "Trade")[0]).toMatchObject({ series: 7n, tick: 450, size: 1_000_000n, taker: ACCOUNT });
  });

  test("failures name the program error, from the error object or the logs", () => {
    expect(programErrorName(DEPLOYMENT.programs.tredio, tredio.TREDIO_ERROR__INDEX_STALE)).toBe("IndexStale");
    const f = failureOf({ InstructionError: [3, { Custom: 6007 }] }, [], ["a", "b", "c", DEPLOYMENT.programs.tredio]);
    expect(f).toMatchObject({ name: "InsufficientFunds", code: 6007, instruction: 3 });
    const fromLogs = failureOf("custom", ["Program log: AnchorError occurred. Error Code: SessionExpired. Error Number: 6003. Error Message: the session has expired."]);
    expect(fromLogs.name).toBe("SessionExpired");
    expect(programErrorName(DEPLOYMENT.programs.faucet, 6001)).toBe("DailyLimit");
  });
});
