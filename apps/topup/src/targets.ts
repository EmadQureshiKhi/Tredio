/**
 * The keys the fleet refill keeps in SOL, from comma-separated `name=address@min/target` entries (SOL
 * amounts), highest priority first; for example `keeper=EAUG...HdBR@0.5/2,sponsor=8Y6p...9QvU@1/3`.
 * A key below its minimum is brought back to its target.
 */
export interface Target {
  name: string;
  address: string;
  /** Lamports. */
  min: bigint;
  target: bigint;
}

export const SOL = 1_000_000_000n;

/** Lamports of a decimal SOL amount (nine decimals at most). */
export function lamports(v: string): bigint {
  if (!/^\d+(\.\d{1,9})?$/.test(v)) throw new Error(`bad amount "${v}"`);
  const [whole, frac = ""] = v.split(".");
  return BigInt(whole!) * SOL + BigInt(frac.padEnd(9, "0"));
}

export function parseTargets(value: string | undefined): Target[] {
  const targets = (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const m = /^([a-z0-9_-]+)=([1-9A-HJ-NP-Za-km-z]{32,44})@([\d.]+)\/([\d.]+)$/.exec(entry);
      if (!m) throw new Error(`bad target "${entry}" (name=address@min/target, in SOL)`);
      const t: Target = { name: m[1]!, address: m[2]!, min: lamports(m[3]!), target: lamports(m[4]!) };
      if (t.target <= t.min) throw new Error(`target "${entry}": the target must be above the minimum`);
      return t;
    });
  const names = new Set(targets.map((t) => t.name));
  if (names.size !== targets.length) throw new Error("target names must be distinct");
  return targets;
}

/** Decimal SOL of lamports, without trailing zeros (at most four decimals). */
export function format(raw: bigint): string {
  const whole = raw / SOL;
  const frac = (((raw % SOL) * 10_000n) / SOL).toString().padStart(4, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}
