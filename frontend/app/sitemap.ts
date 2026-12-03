import type { MetadataRoute } from "next";
import { APP_URL, BACKEND_URL } from "@/lib/config";

/** Rebuilt at most every 10 minutes, so new trends appear without a deploy. */
export const revalidate = 600;

const PAGES: Array<{ path: string; priority: number; changeFrequency: "hourly" | "daily" | "weekly" }> = [
  { path: "/", priority: 1, changeFrequency: "hourly" },
  { path: "/leaders", priority: 0.7, changeFrequency: "hourly" },
  { path: "/copy", priority: 0.6, changeFrequency: "daily" },
  { path: "/autopilot", priority: 0.6, changeFrequency: "daily" },
  { path: "/radar", priority: 0.6, changeFrequency: "hourly" },
  { path: "/deposit", priority: 0.4, changeFrequency: "weekly" },
  { path: "/status", priority: 0.5, changeFrequency: "hourly" },
];

/**
 * The app's public pages and every live trend's page (from the API's trend list). When the API
 * does not answer, the fixed pages still list.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date();
  const fixed = PAGES.map((p) => ({ url: `${APP_URL}${p.path === "/" ? "" : p.path}`, lastModified: now, changeFrequency: p.changeFrequency, priority: p.priority }));
  const trends = await fetch(`${BACKEND_URL}/v1/trends`, { next: { revalidate }, signal: AbortSignal.timeout(5_000) })
    .then((r) => (r.ok ? (r.json() as Promise<{ trends?: Array<{ identifier: string }> }>) : { trends: [] }))
    .catch(() => ({ trends: [] }));
  const live = (trends.trends ?? []).map((t) => ({ url: `${APP_URL}/t/${encodeURIComponent(t.identifier)}`, lastModified: now, changeFrequency: "hourly" as const, priority: 0.8 }));
  return [...fixed, ...live];
}
