import { isIP } from "node:net";
import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "hono/bun";

/**
 * Per-address request limits for the sponsor's routes, in memory (one relayer instance). Each request
 * holds one of the sponsor's in-flight places while it reads accounts and simulates, so one client
 * sending many at once could keep everyone else waiting; this caps what one address may send a minute.
 */

/**
 * The caller's address. With no trusted proxy (`hops` 0) it is the socket's peer; behind proxies that
 * each append the address they saw to X-Forwarded-For (Caddy in front: 1), it is the entry `hops`
 * positions from the right, since entries further left were written by the client. IPv6 counts per /64.
 */
export function clientIp(c: Context, hops: number): string {
  let ip: string | undefined;
  if (hops > 0) {
    const entries = (c.req.header("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (entries.length >= hops) ip = entries[entries.length - hops];
  }
  if (!ip) {
    try {
      ip = getConnInfo(c).remote.address;
    } catch {
      ip = undefined;
    }
  }
  if (!ip || !isIP(ip)) return "unknown";
  if (isIP(ip) === 6) return `${ip.split(":").slice(0, 4).join(":")}::/64`;
  return ip;
}

/** At most `limit` requests a minute from one address (fixed window), answered 429 with Retry-After beyond that. */
export function perAddress(limit: number, hops: number, scope: string, now: () => number = Date.now): MiddlewareHandler {
  const hits = new Map<string, { start: number; count: number }>();
  return async (c, next) => {
    const t = now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (t - v.start >= 60_000) hits.delete(k);
    const key = `${scope}:${clientIp(c, hops)}`;
    const h = hits.get(key);
    if (!h || t - h.start >= 60_000) hits.set(key, { start: t, count: 1 });
    else if (++h.count > limit) {
      const wait = Math.max(1, Math.ceil((h.start + 60_000 - t) / 1000));
      c.header("retry-after", String(wait));
      return c.json({ error: `too many requests from this address; try again in ${wait} s` }, 429);
    }
    await next();
  };
}
