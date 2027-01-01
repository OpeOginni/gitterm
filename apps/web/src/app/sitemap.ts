import type { MetadataRoute } from "next";
import { SITE_URL, getNavPages } from "@/lib/docs/content";

/** The public pages and every docs page. */
export default function sitemap(): MetadataRoute.Sitemap {
  const pages = ["", "/cloud", "/pricing", "/self-host", "/privacy", "/terms"];
  return [
    ...pages.map((p) => ({ url: `${SITE_URL}${p}` })),
    ...getNavPages().map((d) => ({ url: `${SITE_URL}/docs/${d.slug}` })),
  ];
}
