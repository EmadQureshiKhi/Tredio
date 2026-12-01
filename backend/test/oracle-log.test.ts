import { expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { listingBytes } from "@tredio/sdk";
import { decodeListing } from "../src/oracle-log";

test("a listing's bytes read back as the oracle signed them", () => {
  const registry = "DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc" as Address;
  const surfacer = "4CiBrNMaUFF6TGRGFRq9R3wZY9DTV378vxyHRVa5S6Sj" as Address;
  const bytes = listingBytes(registry, {
    slot: 5,
    number: 6,
    observedAt: 1_794_000_000n,
    index: 43_500_000n,
    assetClass: 6,
    smartMoneyConfirmed: false,
    surfacer,
    reviewRequestHash: new Uint8Array(32).fill(1),
    reviewResponseHash: new Uint8Array(32).fill(2),
    asset: "",
    identifier: "topic:world-cup",
  });
  expect(decodeListing(bytes)).toEqual({ slot: 5, number: 6, observedAt: 1_794_000_000, index: 43.5, surfacer, identifier: "topic:world-cup" });
  expect(decodeListing(bytes.subarray(0, bytes.length - 1))).toBeNull();
  expect(decodeListing(new TextEncoder().encode("tredio/report/v1 and more bytes than a listing has at all, padded out to length"))).toBeNull();
});
