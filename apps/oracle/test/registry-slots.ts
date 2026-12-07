import type { RegistryView } from "@tredio/sdk";

/**
 * The registry's slots as the program keeps them, for tests: which trend each slot holds and when that
 * trend was listed (`created_at`, its listing's observation time), which decides its scale.
 */
export function rawOf(held: ReadonlyArray<{ slot: number; number: number; listedAt: number }>): RegistryView["raw"] {
  const slot = (i: number) => {
    const h = held.find((x) => x.slot === i);
    return { number: h?.number ?? 0, createdAt: BigInt(h?.listedAt ?? 0), status: h ? 1 : 0 };
  };
  return { slots: Array.from({ length: 64 }, (_, i) => slot(i)) } as unknown as RegistryView["raw"];
}
