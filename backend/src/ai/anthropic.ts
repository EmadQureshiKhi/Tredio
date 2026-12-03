import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { HttpError } from "../sources/http";
import type { AiReview } from "./evidence";
import type { Provider, Schema } from "./providers";

/**
 * Claude through the Messages API as a review provider. The answer comes back as JSON through
 * structured outputs (`output_config.format`), so it always matches the schema. Server-side
 * fallbacks are on: if the model declines, the API re-runs the request on a fallback model it
 * picks by the refusal's category, in the same call. As with the other providers, the review keeps
 * the exact request body that was sent and the exact response bytes that came back; their SHA-256
 * hashes go on chain with a listing.
 */

/** The fallback beta, and the server's choice of fallback model by refusal category. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const HOST = "api.anthropic.com";

/**
 * The schema as structured outputs takes it: `nullable` becomes a union with null, and the
 * constraints it does not support (array lengths) are left out; the prompt still states them.
 */
export function structuredSchema(s: Schema): Record<string, unknown> {
  if (s.type === "object") {
    return { type: "object", properties: Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, structuredSchema(v)])), required: s.required, additionalProperties: false, ...(s.description ? { description: s.description } : {}) };
  }
  if (s.type === "array") return { type: "array", items: structuredSchema(s.items), ...(s.description ? { description: s.description } : {}) };
  const base: Record<string, unknown> = { type: s.nullable ? [s.type, "null"] : s.type, ...(s.description ? { description: s.description } : {}) };
  if (s.enum) base.enum = s.nullable ? [...s.enum, null] : s.enum;
  return base;
}

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  /** For tests: a client that does not reach the network. */
  client?: Anthropic;
  timeoutMs?: number;
}

export function anthropicProvider(o: AnthropicProviderOptions): Provider {
  const name = `${HOST}:${o.model}`;
  // Retries are the cascade's job (it benches a provider and moves on), so the client makes none.
  const client = o.client ?? new Anthropic({ apiKey: o.apiKey, maxRetries: 0, timeout: o.timeoutMs ?? 180_000 });
  return {
    name,
    async generate(system: string, user: string, schema: Schema) {
      const params: MessageCreateParamsNonStreaming = {
        model: o.model,
        max_tokens: 16_000,
        system,
        messages: [{ role: "user", content: user }],
        output_config: { format: { type: "json_schema", schema: structuredSchema(schema) } },
        fallbacks: "default",
        betas: [FALLBACK_BETA],
      };
      // The SDK sends the params as their JSON with the betas moved into a header.
      const { betas: _betas, ...body } = params;
      const request = JSON.stringify(body);
      let raw: Response;
      try {
        raw = await client.beta.messages.create(params).asResponse();
      } catch (e) {
        if (e instanceof Anthropic.APIError && typeof e.status === "number") throw new HttpError(name, e.status, e.message.slice(0, 500));
        throw e;
      }
      const bytes = await raw.arrayBuffer();
      let response: string;
      try {
        response = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new Error(`${name}: response is not UTF-8`);
      }
      const message = JSON.parse(response) as BetaMessage;
      if (message.stop_reason === "refusal") throw new Error(`${name}: the request was declined (${message.stop_details?.category ?? "no category"})`);
      if (message.stop_reason === "max_tokens") throw new Error(`${name}: the answer was cut off at max_tokens`);
      const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      if (!text) throw new Error(`${name}: empty response`);
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new Error(`${name}: response is not JSON`);
      }
      const review: AiReview = { provider: HOST, model: message.model, request, response };
      return { value, review };
    },
  };
}
