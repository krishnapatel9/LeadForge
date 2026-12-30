import type { MetadataRoute } from "next";
import { SITE } from "../lib/site";

export const dynamic = "force-static";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: ["/", "/faq", "/privacy", "/terms"],
        disallow: ["/needs-approval", "/settings", "/campaigns", "/reports"],
      },
    ],
    sitemap: `${SITE.url}/sitemap.xml`,
    host: SITE.url,
  };
}
