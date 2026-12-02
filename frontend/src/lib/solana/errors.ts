import { faucet, tredio } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "@/lib/config";

/**
 * Program errors by name. The generated clients export one constant per error
 * (`TREDIO_ERROR__INDEX_STALE = 6018`); this maps codes back to names (`IndexStale`) that work in
 * production bundles too, where the generated messages are stripped.
 */

const camel = (snake: string) =>
  snake
    .toLowerCase()
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");

function namesOf(module: Record<string, unknown>, prefix: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const [key, value] of Object.entries(module)) if (key.startsWith(prefix) && typeof value === "number") out.set(value, camel(key.slice(prefix.length)));
  return out;
}

const PROGRAM_ERRORS: Record<string, Map<number, string>> = {
  [DEPLOYMENT.programs.tredio]: namesOf(tredio as unknown as Record<string, unknown>, "TREDIO_ERROR__"),
  [DEPLOYMENT.programs.faucet]: namesOf(faucet as unknown as Record<string, unknown>, "TREDIO_FAUCET_ERROR__"),
};

/** Anchor's own errors the app can meet (account checks before the program body runs). */
const ANCHOR: Record<number, string> = {
  2000: "ConstraintMut",
  2001: "ConstraintHasOne",
  2003: "ConstraintRaw",
  2006: "ConstraintSeeds",
  3012: "AccountNotInitialized",
  3007: "AccountOwnedByWrongProgram",
};

/** A failed instruction's program error name (`IndexStale`), or null when it is not a program's own error. */
export function programErrorName(programId: string | null, code: number): string | null {
  if (programId) {
    const own = PROGRAM_ERRORS[programId]?.get(code);
    if (own) return own;
  }
  return ANCHOR[code] ?? null;
}

/** Every name the Tredio program can fail with (for tests and the plain-words table). */
export const tredioErrorNames = () => [...PROGRAM_ERRORS[DEPLOYMENT.programs.tredio]!.values()];

export interface ProgramFailure {
  /** The program error's name (`InsufficientFunds`), or null. */
  name: string | null;
  code: number | null;
  /** The failing instruction's index in the transaction. */
  instruction: number | null;
  program: string | null;
  /** The runtime's own reason when it is not a custom error (`InsufficientFundsForRent`, ...). */
  raw: string;
}

/**
 * Reads a transaction error (from a status, a simulation or a sponsor refusal) and the logs: which
 * instruction failed, with which custom code, in which program.
 */
export function failureOf(err: unknown, logs: readonly string[] = [], programs: readonly (string | null)[] = []): ProgramFailure {
  const text = typeof err === "string" ? err : JSON.stringify(err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? "";
  let instruction: number | null = null;
  let code: number | null = null;
  const custom = /"InstructionError":\[(\d+),\{"Custom":(\d+)\}\]/.exec(text);
  if (custom) {
    instruction = Number(custom[1]);
    code = Number(custom[2]);
  } else {
    const ix = /"InstructionError":\[(\d+),/.exec(text);
    if (ix) instruction = Number(ix[1]);
  }
  // Logs name the program that failed even when the error object does not carry it.
  const failed = [...logs].reverse().find((l) => / failed: /.test(l));
  const program = (instruction !== null ? programs[instruction] : null) ?? (failed ? (/^Program (\w+) failed/.exec(failed)?.[1] ?? null) : null);
  if (code === null && failed) {
    const hex = /custom program error: 0x([0-9a-f]+)/i.exec(failed);
    if (hex) code = Number.parseInt(hex[1]!, 16);
  }
  const anchor = logs.map((l) => /Error Code: (\w+)\. Error Number: (\d+)/.exec(l)).find(Boolean);
  const name = anchor ? anchor[1]! : code !== null ? programErrorName(program, code) : null;
  const runtime = /"InstructionError":\[\d+,"(\w+)"\]/.exec(text)?.[1] ?? /^"?(\w+)"?$/.exec(text)?.[1] ?? null;
  return { name, code: anchor ? Number(anchor[2]) : code, instruction, program, raw: runtime ?? text };
}
