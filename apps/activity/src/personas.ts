import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { STYLES, type Style } from "./plan";

const persona = z.object({
  /** An invented name; none of the personas is a real person. */
  name: z.string().min(1),
  handle: z.string().regex(/^[a-z0-9_]{3,20}$/),
  style: z.enum(STYLES as [Style, ...Style[]]),
  /** Hours from UTC of the persona's day: it acts between 08:00 and 24:00 there. */
  utcOffset: z.number().min(-12).max(14).default(0),
  /** Keypair files (created on first start when missing): the wallet that owns the account, and its session key. */
  wallet: z.string().min(1),
  session: z.string().min(1),
  /** The session's on-chain daily cap on USDC moved out; the persona itself stops at 90% of it. */
  dailyCapUsdc: z.number().positive().default(150),
  minTradeUsdc: z.number().positive().default(2),
  maxTradeUsdc: z.number().positive().default(20),
});

export type Persona = z.infer<typeof persona>;

/** Reads the personas file; keypair paths resolve against the file's folder. */
export function loadPersonas(file: string): Persona[] {
  const list = z.array(persona).min(1).parse(JSON.parse(readFileSync(file, "utf8")));
  const handles = new Set(list.map((p) => p.handle));
  if (handles.size !== list.length) throw new Error(`${file}: handles must be unique`);
  const at = (p: string) => (isAbsolute(p) ? p : join(dirname(file), p));
  return list.map((p) => ({ ...p, wallet: at(p.wallet), session: at(p.session) }));
}
