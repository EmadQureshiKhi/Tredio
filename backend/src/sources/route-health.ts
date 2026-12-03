import { proxyHost } from "./elfa-proxies";

/**
 * Health of each proxy route (ELFA_PROXIES), shared by Elfa, the keyless fallback and GDELT's
 * fallback lanes. A route that cannot be reached, times out or refuses its own credentials (407)
 * rests, and each failure in a row doubles its rest up to an hour, so a dead proxy is tried again
 * about hourly instead of on every request; one answer through it clears the record. Elfa writes
 * here but rests its keys on its own (KeyRing), so a keyless host that hangs never benches an
 * Elfa key.
 */

export type RouteFailure = "down" | "auth";

/** The first rest after a route stopped answering. */
export const ROUTE_FIRST_REST_MS = 5 * 60_000;
/** A route refusing its credentials needs a config fix: it rests at least this long. */
export const ROUTE_AUTH_REST_MS = 60 * 60_000;
export const ROUTE_MAX_REST_MS = 60 * 60_000;

/**
 * Whether an HTTP answer received through a route is the route's own failure rather than the
 * target's: a 407, or an empty 403, 502, 503 or 504 (a proxy refusing or failing to connect; the
 * services behind the routes explain their refusals in a body).
 */
export function routeFailure(status: number, emptyBody: boolean): RouteFailure | null {
  if (status === 407) return "auth";
  return emptyBody && (status === 403 || status === 502 || status === 503 || status === 504) ? "down" : null;
}

export interface RouteRest {
  /** Host and port only (proxyHost), never the credentials. */
  route: string;
  reason: RouteFailure;
  until: number;
  failures: number;
}

interface State {
  until: number;
  nextMs: number;
  reason: RouteFailure;
  failures: number;
}

export class RouteHealth {
  private readonly routes = new Map<string, State>();

  constructor(private readonly now: () => number = Date.now) {}

  /** False while the route rests after a failure. */
  ready(proxy: string): boolean {
    return (this.routes.get(proxy)?.until ?? 0) <= this.now();
  }

  fail(proxy: string, reason: RouteFailure): void {
    const s = this.routes.get(proxy) ?? { until: 0, nextMs: ROUTE_FIRST_REST_MS, reason, failures: 0 };
    const ms = reason === "auth" ? Math.max(ROUTE_AUTH_REST_MS, s.nextMs) : s.nextMs;
    s.until = this.now() + ms;
    s.nextMs = Math.min(s.nextMs * 2, ROUTE_MAX_REST_MS);
    s.reason = reason;
    s.failures++;
    this.routes.set(proxy, s);
  }

  /** The route answered: it is healthy again. */
  ok(proxy: string): void {
    this.routes.delete(proxy);
  }

  /** Routes resting now, by host. */
  resting(): RouteRest[] {
    const t = this.now();
    return [...this.routes]
      .filter(([, s]) => s.until > t)
      .map(([proxy, s]) => ({ route: proxyHost(proxy), reason: s.reason, until: s.until, failures: s.failures }));
  }
}
