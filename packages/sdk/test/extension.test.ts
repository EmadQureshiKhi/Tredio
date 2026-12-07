import { describe, expect, test } from "bun:test";
import { address, getAddressEncoder } from "@solana/kit";
import {
  DEFAULT_FAIR_PARAMS,
  DEFAULT_FAIR_PARAMS_WAD,
  fairParamsFloat,
  fairParamsFromExt,
  fairParamsOf,
  hasFallbackReport,
  POOL_EXT_LEN,
  POOL_EXT_OFFSET,
  poolExtensionOf,
  REGISTRY_EXT_LEN,
  REGISTRY_LEN,
  registryExtensionOf,
  tredio,
  upProbability,
  upProbabilityWad,
} from "../src";

// The program's own vectors (math.rs `fair_params_vectors`): a calmer index (0.09 a day), a change every
// 30 minutes and a fade of 0.3 a day in log terms.
const PARAMS = fairParamsFromExt(1_041_666_666_666n, 555_555_555_555_555n, -3_472_222_222_222n);
const VECTORS: Array<[bigint, bigint, bigint, bigint]> = [
  [50_000_000n, 50_000_000n, 3_600n, 362_405_427_786_543_214n],
  [55_000_000n, 50_000_000n, 86_400n, 247_524_758_503_862_270n],
  [50_000_000n, 45_000_000n, 900n, 980_000_000_000_000_000n],
  [60_000_000n, 50_000_000n, 86_400n, 347_432_564_378_836_275n],
];

describe("fair-value parameters", () => {
  test("zero parameters are today's constants, and the defaults change nothing", () => {
    expect(fairParamsFromExt(0n, 0n, 0n)).toEqual(DEFAULT_FAIR_PARAMS_WAD);
    for (const [i, o, t] of VECTORS) expect(upProbabilityWad(i, o, t, DEFAULT_FAIR_PARAMS_WAD)).toBe(upProbabilityWad(i, o, t));
    expect(upProbability(55, 50, 3600, DEFAULT_FAIR_PARAMS)).toBe(upProbability(55, 50, 3600));
  });

  test("the exact model matches the program's vectors under other parameters", () => {
    for (const [i, o, t, want] of VECTORS) expect(upProbabilityWad(i, o, t, PARAMS)).toBe(want);
  });

  test("the float model follows the exact one within 1e-6 under the same parameters", () => {
    const f = fairParamsFloat(PARAMS);
    for (const [i, o, t, want] of VECTORS) expect(Math.abs(upProbability(Number(i), Number(o), Number(t), f) - Number(want) / 1e18)).toBeLessThan(1e-6);
  });

  test("a fading drift lowers Up's value at the money", () => {
    expect(upProbabilityWad(50_000_000n, 50_000_000n, 86_400n, PARAMS)).toBeLessThan(upProbabilityWad(50_000_000n, 50_000_000n, 86_400n));
  });
});

describe("extensions", () => {
  test("an account that was not extended has none", () => {
    expect(registryExtensionOf(new Uint8Array(REGISTRY_LEN))).toBeNull();
    expect(poolExtensionOf(new Uint8Array(33))).toBeNull();
    expect(fairParamsOf(new Uint8Array(REGISTRY_LEN))).toEqual(DEFAULT_FAIR_PARAMS_WAD);
  });

  test("a zeroed extension is every rule off at its defaults", () => {
    const e = registryExtensionOf(new Uint8Array(REGISTRY_LEN + REGISTRY_EXT_LEN))!;
    expect(e.attested).toBeNull();
    expect([e.fallbackAfter, e.fallbackMaxMoveBps]).toEqual([300, 2_000]);
    expect(e.fair).toEqual(DEFAULT_FAIR_PARAMS_WAD);
    const p = poolExtensionOf(new Uint8Array(POOL_EXT_OFFSET + POOL_EXT_LEN))!;
    expect([p.insurance, p.deficit, p.rules, p.slots.length]).toEqual([0n, 0n, 0n, 64]);
  });

  test("fields decode at the program's offsets", () => {
    const d = new Uint8Array(REGISTRY_LEN + REGISTRY_EXT_LEN);
    const key = address("8eGK1BNnDPs6dPcXmUsj8SHmjcCK8i459ULJ9FW8v8Pt");
    d.set(getAddressEncoder().encode(key), REGISTRY_LEN);
    const dv = new DataView(d.buffer, REGISTRY_LEN);
    dv.setBigInt64(32, 1_800_000_000n, true);
    dv.setBigInt64(40, 120n, true);
    dv.setBigInt64(72, -5n, true);
    dv.setBigUint64(160 + 8 * 3, 42_000_000n, true);
    dv.setUint32(160 + 8 * 64 + 4 * 3, 7, true);
    const e = registryExtensionOf(d)!;
    expect([e.attested, e.attestedSignedAt, e.fallbackAfter, e.fair.driftPerSecWad, e.anchors[3]]).toEqual([key, 1_800_000_000, 120, -5n, { number: 7, index: 42_000_000n }]);

    const p = new Uint8Array(POOL_EXT_OFFSET + POOL_EXT_LEN);
    const pv = new DataView(p.buffer, POOL_EXT_OFFSET);
    pv.setBigUint64(0, 9n, true);
    pv.setBigUint64(16, 3n, true);
    const slot = 128 + 152 * 2;
    pv.setUint32(slot, 5, true);
    pv.setBigUint64(slot + 8, 2n ** 64n - 1n, true);
    pv.setBigUint64(slot + 16, 1n, true);
    pv.setBigUint64(slot + 80 + 32, 2n ** 64n - 7n, true);
    pv.setBigUint64(slot + 80 + 40, 2n ** 64n - 1n, true);
    const x = poolExtensionOf(p)!;
    expect([x.insurance, x.rules, x.slots[2]!.trendNumber, x.slots[2]!.long.qty, x.slots[2]!.short.owed]).toEqual([9n, 3n, 5, 2n ** 65n - 1n, -7n]);
  });

  test("a fallback report is named from its event", () => {
    const d = Uint8Array.from([...tredio.FALLBACK_REPORT_EVENT_DISCRIMINATOR, 1, 2, 3]);
    const line = `Program data: ${btoa(String.fromCharCode(...d))}`;
    expect(hasFallbackReport(["Program log: x", line])).toBe(true);
    expect(hasFallbackReport(["Program data: AAAAAAAAAAA="])).toBe(false);
    expect(hasFallbackReport(null)).toBe(false);
  });
});
