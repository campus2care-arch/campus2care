import type { MetadataRoute } from "next";

// /interview covers the token booking links and the staff and admin pages under it.
// /availability is left crawlable so crawlers can read its own noindex tag.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/api/", "/interview"] },
    sitemap: "https://www.campus2care.org/sitemap.xml",
  };
}
