import type { NextConfig } from "next";

// Pages only. The /api routes set their own headers, and several are charts that Notion embeds.
// Notion may frame a page; no other site may. No X-Frame-Options: it cannot allow just Notion.
const pageHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'self' https://app.notion.com https://www.notion.so https://*.notion.so https://*.notion.site" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/((?!api/).*)", headers: pageHeaders }];
  },
  async redirects() {
    return [
      { source: "/apply", destination: "/application", permanent: false },
      { source: "/apply/bu", destination: "/application?campus=bu", permanent: false },
      { source: "/apply/bc", destination: "/application?campus=bc", permanent: false },
      { source: "/application/bu", destination: "/application?campus=bu", permanent: false },
      { source: "/application/bc", destination: "/application?campus=bc", permanent: false },
      { source: "/bu/application", destination: "/application?campus=bu", permanent: false },
      { source: "/bc/application", destination: "/application?campus=bc", permanent: false },
      { source: "/bu/apply", destination: "/application?campus=bu", permanent: false },
      { source: "/bc/apply", destination: "/application?campus=bc", permanent: false },
    ];
  },
};

export default nextConfig;
