import { Hono } from "hono";
import type { Store } from "../store";

/**
 * GET /reviews/:hash: an AI review by the response hash (or the request hash) a listing recorded
 * on chain, with the exact request body sent and response body received. Anyone can hash the two
 * bodies (SHA-256 of their UTF-8 bytes) and compare with the trend's `reviewRequestHash` and
 * `reviewResponseHash`.
 */
export function reviewRoutes(store: Pick<Store, "review">): Hono {
  const app = new Hono();
  app.get("/reviews/:hash", async (c) => {
    const hash = c.req.param("hash").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return c.json({ error: "bad review hash" }, 400);
    const r = await store.review(hash);
    if (!r) return c.json({ error: "no such review" }, 404);
    return c.json({
      requestHash: r.requestHash,
      responseHash: r.responseHash,
      provider: r.provider,
      model: r.model,
      request: r.request,
      response: r.response,
      createdAt: r.createdAt.toISOString(),
    });
  });
  return app;
}
