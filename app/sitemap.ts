import type { MetadataRoute } from "next";

// Public, indexable pages only. Add a page here when it should appear in search.
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: "https://www.campus2care.org/" },
    { url: "https://www.campus2care.org/application" },
    { url: "https://www.campus2care.org/sponsors" },
  ];
}
