/** Program errors by name: the generated `TREDIO_ERROR__*` codes, read from a transaction error or its logs. */
import { tredio } from "@tredio/sdk";

export interface ProgramError {
  /** The program's error number (6000 and up), or null when it is not a Tredio error. */
  code: number | null;
  /** The error's name as the program declares it, for example SessionExpired. */
  name: string;
  message: string;
}

const pascal = (s: string) => s.toLowerCase().replace(/(^|_)([a-z0-9])/g, (_, __, c: string) => c.toUpperCase());

/** Every Tredio error code with its name and message. */
export const ERRORS: ReadonlyMap<number, { name: string; message: string }> = new Map(
  Object.entries(tredio)
    .filter(([k, v]) => k.startsWith("TREDIO_ERROR__") && typeof v === "number")
    .map(([k, v]) => {
      const code = v as number;
      let message = "";
      try {
        message = tredio.getTredioErrorMessage(code as tredio.TredioError) ?? "";
      } catch {
        // No messages in production bundles; the name is enough.
      }
      return [code, { name: pascal(k.slice("TREDIO_ERROR__".length)), message }];
    }),
);

const ANCHOR_LOG = /Error Code: (\w+)\. Error Number: (\d+)\. Error Message: (.*?)\.?$/;
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

/** The error a failed transaction or simulation carries, by name when the program raised it. */
export function programError(err: unknown, logs: readonly string[] = []): ProgramError | null {
  if (err === null || err === undefined) return null;
  for (const line of [...logs].reverse()) {
    const m = ANCHOR_LOG.exec(line);
    if (m) return { code: Number(m[2]), name: m[1]!, message: m[3]! };
  }
  const custom = /"Custom"\s*:\s*(\d+)/.exec(json(err));
  if (custom) {
    const code = Number(custom[1]);
    const known = ERRORS.get(code);
    if (known) return { code, ...known };
    return { code, name: `Custom${code}`, message: `custom program error ${code}` };
  }
  const text = typeof err === "string" ? err : json(err);
  return { code: null, name: typeof err === "string" ? err : Object.keys(err as object)[0] ?? "TransactionError", message: text };
}
