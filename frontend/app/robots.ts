import type { MetadataRoute } from "next";
import { APP_URL } from "@/lib/config";

/** Every public page may be crawled; personal pages (settings, portfolio) carry nothing worth indexing. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/settings", "/portfolio", "/share/"] }],
    sitemap: `${APP_URL}/sitemap.xml`,
    host: APP_URL,
  };
}
