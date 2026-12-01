import type { NextConfig } from "next";
import path from "node:path";

// Security headers for every response. The dashboard must never appear in search results,
// so every response also carries X-Robots-Tag: noindex (and public/robots.txt disallows everything).
const securityHeaders = [
  { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  // The browser only talks to this app (Supabase and every API are called from the server). Images are limited to
  // this site, so a link planted in AI-generated text cannot load a remote image to leak data.
  // 'unsafe-inline' scripts are needed for Next.js's inline bootstrap without per-request nonces; 'unsafe-eval' in dev only.
  {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'"}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join("; "),
  },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Only used by `next dev` (Turbopack). Production builds use webpack (`next build --webpack`),
  // the same setup that works on Hostinger for the website.
  turbopack: { root: path.join(__dirname) },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
