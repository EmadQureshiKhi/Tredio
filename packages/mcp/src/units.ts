/**
 * Decimal strings and the integer units the program keeps: USDC, outcome tokens and coins carry 6
 * decimals, the index carries 6 decimals (1e6 is one point), book prices are ticks of 0.001 USDC.
 */

export const DECIMALS = 6;
export const ONE = 1_000_000n;
export const TICK = 1_000n;
export const LOT = 1_000n;
export const MIN_TICK = 1;
export const MAX_TICK = 999;

/** Integer units of a decimal string or number with at most `decimals` places; throws on anything else. */
export function toUnits(value: string | number | bigint, decimals = DECIMALS): bigint {
  if (typeof value === "bigint") return value * 10n ** BigInt(decimals);
  const s = typeof value === "number" ? numberText(value) : value.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`${JSON.stringify(value)} is not a non-negative decimal amount`);
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`${s} has more than ${decimals} decimal places`);
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** A decimal string of integer units, without trailing zeros ("12.5", "0", "-0.25"). */
export function fromUnits(units: bigint | number, decimals = DECIMALS): string {
  const u = BigInt(units);
  const neg = u < 0n;
  const a = neg ? -u : u;
  const scale = 10n ** BigInt(decimals);
  const whole = a / scale;
  const frac = (a % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

function numberText(n: number): string {
  if (!Number.isFinite(n) || n < 0) throw new Error(`${n} is not a non-negative amount`);
  // Plain notation (no exponent) with enough digits for 6 decimals.
  return n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
}

/** USDC, tokens or coins as a decimal string. */
export const usdc = (u: bigint | number) => fromUnits(u);
/** Index units as points (a number, at most 6 decimals). */
export const points = (index: bigint | number) => Number(fromUnits(index));
/** A book tick as a USDC price string. */
export const tickPrice = (tick: number) => fromUnits(BigInt(tick) * TICK);
