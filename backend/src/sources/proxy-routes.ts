/**
 * The proxy routes (PROXY_ROUTES): http(s) proxies that carry the keyless sources' fallback and
 * GDELT's extra lanes (proxy-pool.ts). Route credentials never reach a log: a route shows as its
 * host and port, plus its username's last four characters.
 */

/** A secret as its last four characters. */
export const maskKey = (key: string) => `...${key.slice(-4)}`;

/**
 * A route URL as host and port, plus its username's last four characters when it has one. Never
 * the password; an unparsable URL shows as "invalid proxy".
 */
export function proxyHost(proxy: string): string {
  try {
    const u = new URL(proxy);
    const host = `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
    const user = decodeURIComponent(u.username);
    return user ? `${host} (user ${maskKey(user)})` : host;
  } catch {
    return "invalid proxy";
  }
}

/** Checks one route URL; the error names the entry by position, never its text (it holds credentials). */
export function validProxy(proxy: string, i: number): URL {
  let u: URL;
  try {
    u = new URL(proxy);
  } catch {
    throw new Error(`PROXY_ROUTES entry ${i + 1} is not a URL (expected http://user:pass@host:port)`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`PROXY_ROUTES entry ${i + 1} must be an http:// or https:// proxy`);
  if (!u.hostname) throw new Error(`PROXY_ROUTES entry ${i + 1} needs a host`);
  return u;
}

/** Checks every route and refuses two entries naming the same proxy (one route would carry twice its share). */
export function validRoutes(proxies: readonly string[]): string[] {
  const seen = new Map<string, number>();
  proxies.forEach((p, i) => {
    const u = validProxy(p, i);
    const id = `${decodeURIComponent(u.username)}@${u.hostname}:${u.port || u.protocol}`;
    const first = seen.get(id);
    if (first !== undefined) throw new Error(`PROXY_ROUTES entries ${first + 1} and ${i + 1} are the same proxy`);
    seen.set(id, i);
  });
  return [...proxies];
}
