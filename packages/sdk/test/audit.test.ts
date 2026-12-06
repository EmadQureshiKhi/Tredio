import { describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { getAddressDecoder, getBase58Decoder } from "@solana/kit";
import { decodeListing, decodeReport, listingBytes, ED25519_PROGRAM, instructionsOf, meetsThreshold, reportBytes, signEd25519, signedPayloadOf, signerSetOf, thresholdSignaturesInstruction, tredio, TREDIO_PROGRAM_ADDRESS } from "../src";

const registry = getAddressDecoder().decode(new Uint8Array(32).fill(7));
const seeds = [1, 2, 3, 4].map((n) => new Uint8Array(32).fill(n));
const members = seeds.map((s) => getAddressDecoder().decode(ed25519.getPublicKey(s)));
const BUDGET = { program: "ComputeBudget111111111111111111111111111111", data: new Uint8Array([2, 0, 0, 0, 0]) };

/** A report transaction as the oracle sends it: two budget instructions, the signatures, the report. */
function reportTx(signers: Uint8Array[], tamper = false) {
  const bytes = reportBytes(registry, 42n, 1_800_000_000n, [{ slot: 3, number: 9, index: 41_500_000n }, { slot: 5, number: 11, index: 12_000_000n }]);
  const pre = thresholdSignaturesInstruction(signers.map((s) => signEd25519(s, bytes)), 3, bytes.length);
  const submit = tredio.getSubmitReportInstruction({ config: registry, registry, report: bytes });
  const data = Uint8Array.from(submit.data);
  if (tamper) data[data.length - 1]! ^= 1;
  return [BUDGET, BUDGET, { program: ED25519_PROGRAM as string, data: Uint8Array.from(pre.data!) }, { program: TREDIO_PROGRAM_ADDRESS as string, data }];
}

describe("the oracle audit", () => {
  test("decodes report bytes", () => {
    const r = decodeReport(reportBytes(registry, 42n, 1_800_000_000n, [{ slot: 3, number: 9, index: 41_500_000n }]))!;
    expect(r).toEqual({ registry, runId: 42n, observedAt: 1_800_000_000n, updates: [{ slot: 3, number: 9, index: 41_500_000n }] });
    expect(decodeReport(new Uint8Array(80))).toBeNull();
    const zero = new Uint8Array(32);
    const l = decodeListing(listingBytes(registry, { slot: 4, number: 61, observedAt: 1_800_000_123n, index: 37_250_000n, assetClass: 6, smartMoneyConfirmed: false, surfacer: registry, reviewRequestHash: zero, reviewResponseHash: zero, asset: "", identifier: "topic:ufc" }))!;
    expect(l).toEqual({ registry, slot: 4, number: 61, observedAt: 1_800_000_123n, index: 37_250_000n, identifier: "topic:ufc" });
    expect(decodeListing(reportBytes(registry, 42n, 1_800_000_000n, []))).toBeNull();
  });

  test("every signature verifies over the exact bytes the registry received", () => {
    const p = signedPayloadOf(reportTx(seeds.slice(0, 3)))!;
    expect(p.kind).toBe("report");
    expect(p.signers).toEqual(members.slice(0, 3));
    expect(p.invalid).toBe(0);
    expect(decodeReport(p.bytes)?.updates.length).toBe(2);
  });

  test("bytes changed after signing fail every signature", () => {
    const p = signedPayloadOf(reportTx(seeds.slice(0, 3), true))!;
    expect(p.signers).toEqual([]);
    expect(p.invalid).toBe(3);
  });

  test("a repeated signer counts once", () => {
    expect(signedPayloadOf(reportTx([seeds[0]!, seeds[0]!, seeds[1]!]))!.signers).toEqual(members.slice(0, 2));
  });

  test("signatures in a precompile after the report instruction do not count, as on chain", () => {
    const [b1, b2, pre, submit] = reportTx(seeds.slice(0, 3));
    expect(signedPayloadOf([b1!, b2!, submit!, pre!])!.signers).toEqual([]);
  });

  test("a transaction without a report or listing is not a payload", () => {
    expect(signedPayloadOf([BUDGET])).toBeNull();
  });
  test("reads the signer set a set_signers or init_registry installs, and only on this registry", () => {
    const admin = members[3]!;
    const other = getAddressDecoder().decode(new Uint8Array(32).fill(9));
    const set = tredio.getSetSignersInstructionDataEncoder().encode({ signers: members.slice(0, 3), threshold: 2 });
    const ix = (data: Uint8Array, reg = registry) => ({ program: TREDIO_PROGRAM_ADDRESS as string, accounts: [other as string, reg as string, admin as string], data });
    expect(signerSetOf([BUDGET as never, ix(Uint8Array.from(set))], registry)).toEqual({ signers: members.slice(0, 3), threshold: 2 });
    expect(signerSetOf([ix(Uint8Array.from(set), other)], registry)).toBeNull();
    const init = tredio.getInitRegistryInstructionDataEncoder().encode({
      params: { stalenessLimit: 21_600n, maxMoveBps: 1_000n, attentionFloor: 1_000_000n, coolingWindow: 3_600n, retireWindow: 7_200n, staleRetireWindow: 21_600n, settlementTolerance: 900n, maxReportAge: 600n, maxFutureSkew: 60n },
      signers: members,
      threshold: 3,
    });
    expect(signerSetOf([ix(Uint8Array.from(init))], registry)).toEqual({ signers: members, threshold: 3 });
    const submit = tredio.getSubmitReportInstruction({ config: registry, registry, report: new Uint8Array(80) });
    expect(signerSetOf([ix(Uint8Array.from(submit.data))], registry)).toBeNull();
  });

  test("finds a set_signers the multisig's vault made by CPI inside its execute, as the admin does now", () => {
    const admin = members[3]!;
    const other = getAddressDecoder().decode(new Uint8Array(32).fill(9));
    const squads = getAddressDecoder().decode(new Uint8Array(32).fill(7));
    const keys = [admin, squads, TREDIO_PROGRAM_ADDRESS, other, registry] as string[];
    const set = tredio.getSetSignersInstructionDataEncoder().encode({ signers: members.slice(0, 3), threshold: 2 });
    const b58 = (b: Uint8Array) => getBase58Decoder().decode(b);
    const top = [{ programIdIndex: 1, accounts: [0], data: b58(new Uint8Array([1, 2, 3])) }];
    const inner = [{ index: 0, instructions: [{ programIdIndex: 2, accounts: [3, 4, 0], data: b58(Uint8Array.from(set)) }] }];
    const ixs = instructionsOf(keys, top, inner);
    expect(ixs.map((i) => i.program)).toEqual([squads, TREDIO_PROGRAM_ADDRESS]);
    expect(signerSetOf(ixs, registry)).toEqual({ signers: members.slice(0, 3), threshold: 2 });
    // Looking only at the transaction's own instructions misses it.
    expect(signerSetOf(instructionsOf(keys, top, []), registry)).toBeNull();
  });

  test("a report is judged by the set it names: three of four old members pass three of five, not four of six", () => {
    const p = signedPayloadOf(reportTx(seeds.slice(0, 3)))!;
    const c = { wellFormed: true, payload: p };
    expect(meetsThreshold(c, [...members, "x"], 3)).toBe(true);
    expect(meetsThreshold(c, [...members, "x", "y"], 4)).toBe(false);
    expect(meetsThreshold({ ...c, wellFormed: false }, members, 1)).toBe(false);
  });
});
