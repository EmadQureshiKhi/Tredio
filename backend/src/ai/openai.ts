import type { Fetch } from "../sources/http";
import { HttpError } from "../sources/http";
import type { AiReview } from "./evidence";
import type { Provider, Schema } from "./providers";

/**
 * Any OpenAI-compatible chat-completions endpoint as a review provider (Gemini's
 * `https://generativelanguage.googleapis.com/v1beta/openai/`, or any other). Tredio writes the
 * request JSON itself and reads the response body as received, so the review keeps exactly the
 * bytes that went out and came back: both are stored, and their SHA-256 hashes go on chain with a
 * listing. The answer is asked for as a JSON object, with the schema in the prompt, which every
 * compatible endpoint understands.
 */

/** The body as text, refusing bytes that are not UTF-8 so the stored text re-encodes to exactly what arrived. */
async function exactText(provider: string, res: Response): Promise<string> {
  const bytes = await res.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${provider}: response is not UTF-8`);
  }
}

function parseJsonText(provider: string, text: unknown): unknown {
  if (typeof text !== "string" || text.length === 0) throw new Error(`${provider}: empty response`);
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`${provider}: response is not JSON`);
  }
}

export interface ChatProviderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: Fetch;
  timeoutMs?: number;
}

export function chatProvider(o: ChatProviderOptions): Provider {
  const host = new URL(o.baseUrl).host;
  const name = `${host}:${o.model}`;
  const url = new URL("chat/completions", o.baseUrl.endsWith("/") ? o.baseUrl : `${o.baseUrl}/`).toString();
  const fetchImpl = o.fetchImpl ?? fetch;
  return {
    name,
    async generate(system: string, user: string, schema: Schema) {
      const request = JSON.stringify({
        model: o.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: `${user}\n\nAnswer with JSON only, matching this schema:\n${JSON.stringify(schema)}` },
        ],
        response_format: { type: "json_object" },
      });
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Bearer ${o.apiKey}`, accept: "application/json", "content-type": "application/json" },
        body: request,
        signal: AbortSignal.timeout(o.timeoutMs ?? 120_000),
      });
      if (!res.ok) throw new HttpError(name, res.status, (await res.text().catch(() => "")).slice(0, 500));
      const response = await exactText(name, res);
      let completion: { choices?: Array<{ message?: { content?: string | null } }> };
      try {
        completion = JSON.parse(response);
      } catch {
        throw new Error(`${name}: completion is not JSON`);
      }
      const value = parseJsonText(name, completion.choices?.[0]?.message?.content);
      const review: AiReview = { provider: host, model: o.model, request, response };
      return { value, review };
    },
  };
}
