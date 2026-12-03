import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { anthropicProvider, structuredSchema } from "../src/ai/anthropic";
import type { Schema } from "../src/ai/providers";
import { HttpError } from "../src/sources/http";

const schema: Schema = {
  type: "object",
  properties: {
    items: { type: "array", minItems: 1, maxItems: 3, items: { type: "object", properties: { verdict: { type: "string", enum: ["approve", "reject"] }, note: { type: "string", nullable: true } }, required: ["verdict", "note"], additionalProperties: false } },
  },
  required: ["items"],
  additionalProperties: false,
};

/** A client whose requests never leave the process: each answer is the next status and body. */
function fakeClient(answers: Array<{ status: number; body: unknown }>, seen: Array<{ url: string; headers: Headers; body: string }>) {
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    const a = answers.shift()!;
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
  };
  return new Anthropic({ apiKey: "test-key-0000", fetch: fetch as never, maxRetries: 0 });
}

const message = (text: string, stop_reason = "end_turn") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content: [{ type: "text", text }],
  stop_reason,
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
});

describe("anthropic provider", () => {
  test("the schema is translated for structured outputs: nullable becomes a union, array lengths are left out", () => {
    const s = structuredSchema(schema) as { properties: { items: { items: { properties: Record<string, unknown> }; minItems?: number } } };
    expect(s.properties.items.minItems).toBeUndefined();
    expect(s.properties.items.items.properties.note).toEqual({ type: ["string", "null"] });
    expect(s.properties.items.items.properties.verdict).toEqual({ type: "string", enum: ["approve", "reject"] });
  });

  test("an answer is the parsed JSON, kept with the exact request and response bytes", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string }> = [];
    const answer = message('{"items":[{"verdict":"approve","note":null}]}');
    const p = anthropicProvider({ apiKey: "k", model: "claude-opus-5-5", client: fakeClient([{ status: 200, body: answer }], seen) });
    const { value, review } = await p.generate("system", "user", schema, "test");
    expect(value).toEqual({ items: [{ verdict: "approve", note: null }] });
    expect(review!.response).toBe(JSON.stringify(answer));
    expect(review!.request).toBe(seen[0]!.body);
    const sent = JSON.parse(seen[0]!.body);
    expect(sent.output_config.format.type).toBe("json_schema");
    expect(sent.fallbacks).toBe("default");
    expect(seen[0]!.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
  });

  test("an HTTP refusal becomes an HttpError, so the cascade benches the provider and moves on", async () => {
    const p = anthropicProvider({ apiKey: "k", model: "claude-opus-5-5", client: fakeClient([{ status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "slow down" } } }], []) });
    const err = await p.generate("s", "u", schema, "t").catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(429);
  });

  test("a declined request and a cut-off answer are errors, not reviews", async () => {
    const declined = anthropicProvider({ apiKey: "k", model: "m", client: fakeClient([{ status: 200, body: message("", "refusal") }], []) });
    await expect(declined.generate("s", "u", schema, "t")).rejects.toThrow("declined");
    const cut = anthropicProvider({ apiKey: "k", model: "m", client: fakeClient([{ status: 200, body: message('{"items":[', "max_tokens") }], []) });
    await expect(cut.generate("s", "u", schema, "t")).rejects.toThrow("max_tokens");
  });
});
