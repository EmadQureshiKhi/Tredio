import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { STYLES, type Style } from "./plan";

const handle = z.string().regex(/^[a-z0-9_]{3,20}$/);

/**
 * What a persona does beside trading, through the API (each part is optional):
 * - calls and posts on live trends, signed by its caller identity, which it links to its account;
 * - `channel`: sells early access to paid signals, one for each perp it opens or closes;
 * - `buys`: buys early access to other personas' channels (and with `copy`, Autopilot copies them);
 * - `copies`: Autopilot copies other personas' perps into its account;
 * - `rules`: Autopilot rules it keeps running on live trends.
 */
const social = z.object({
  /** The caller identity's keypair file (created on first start when missing). */
  identity: z.string().min(1),
  /** The public profile; it must say the persona is a demo trader the team runs. */
  bio: z.string().max(160).refine((b) => /demo trader run by the tredio team/i.test(b), "the bio must say the persona is a demo trader run by the Tredio team"),
  callsPerDay: z.number().min(0).max(10).default(1.5),
  postsPerDay: z.number().min(0).max(20).default(2),
  channel: z.object({ priceUsdc: z.number().positive().max(100), periodDays: z.number().int().min(1).max(90), revealDelaySec: z.number().int().min(300).max(604_800) }).optional(),
  buys: z.array(z.object({ handle, copy: z.boolean().default(false), marginUsdc: z.number().positive().max(100).default(3) })).default([]),
  copies: z.array(z.object({ handle, marginUsdc: z.number().positive().max(100).default(3) })).default([]),
  rules: z.number().int().min(0).max(3).default(0),
  /** The daily USDC cap of the session Autopilot trades this account with. */
  autopilotDailyCapUsdc: z.number().positive().default(60),
});

const persona = z.object({
  /** An invented name; none of the personas is a real person. */
  name: z.string().min(1),
  handle,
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
  social: social.optional(),
});

export type Persona = z.infer<typeof persona>;
export type Social = NonNullable<Persona["social"]>;

/** Reads the personas file; keypair paths resolve against the file's folder, and every handle a persona names must be another persona's. */
export function loadPersonas(file: string): Persona[] {
  const list = z.array(persona).min(1).parse(JSON.parse(readFileSync(file, "utf8")));
  const handles = new Set(list.map((p) => p.handle));
  if (handles.size !== list.length) throw new Error(`${file}: handles must be unique`);
  for (const p of list) {
    const named = [...(p.social?.buys ?? []), ...(p.social?.copies ?? [])].map((x) => x.handle);
    for (const h of named) if (!handles.has(h) || h === p.handle) throw new Error(`${file}: ${p.handle} names ${h}, which is not another persona`);
    for (const b of p.social?.buys ?? []) if (!list.find((x) => x.handle === b.handle)?.social?.channel) throw new Error(`${file}: ${p.handle} buys ${b.handle}'s signals, but ${b.handle} sells none`);
  }
  const at = (p: string) => (isAbsolute(p) ? p : join(dirname(file), p));
  return list.map((p) => ({ ...p, wallet: at(p.wallet), session: at(p.session), ...(p.social ? { social: { ...p.social, identity: at(p.social.identity) } } : {}) }));
}
