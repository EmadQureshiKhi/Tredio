/** What every tool shares: argument shapes and the wrapper that turns answers and errors into MCP results. */
import { z } from "zod";

export const trendArg = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(#?\d{1,9}|[a-z0-9:._-]{1,64})$/, "a trend identifier such as topic:world-cup, or its number such as #3");
export const address = z
  .string()
  .trim()
  .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "a base58 Solana address");
export const seriesId = z.union([z.string().trim().regex(/^\d{1,19}$/), z.number().int().positive()]).transform((v) => BigInt(v));
export const windowArg = z.enum(["15m", "24h", "7d"]);
export const amount = z.union([z.string().trim().regex(/^\d+(\.\d{1,6})?$/, "a decimal amount with at most 6 places"), z.number().positive()]).transform(String);

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

export type Result = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

export const run =
  <A>(fn: (args: A) => Promise<Record<string, unknown>>) =>
  async (args: A): Promise<Result> => {
    try {
      const data = JSON.parse(json(await fn(args))) as Record<string, unknown>;
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch (e) {
      return { content: [{ type: "text", text: String((e as Error).message ?? e) }], isError: true };
    }
  };
