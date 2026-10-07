import type { NextConfig } from "next";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  // HSTS only meaningful on HTTPS; harmless on localhost.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  // Report-only first — tighten to Content-Security-Policy after reviewing reports.
  {
    key: "Content-Security-Policy-Report-Only",
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data:",
      "connect-src 'self' https: wss:",
      "frame-ancestors 'self'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The droplet pipeline ships .next/standalone as the deploy artifact so the
  // droplet never builds. `next start` on the box is unaffected.
  output: "standalone",
  // sharp 0.35 loads its libvips/libheif version manifest through a
  // template-literal require that output tracing cannot follow, and the
  // tracer's copy-all-of-@img special case is keyed on sharp's pre-0.35 entry
  // (sharp/lib/index.js). Without versions.json the bundled sharp reports no
  // libheif version and Next's AVIF guard fails closed: AVIF sources would be
  // served at their original size and format. Ship the manifests explicitly;
  // lib/image-optimizer-standalone.test.ts fails if the bundle would lose them.
  outputFileTracingIncludes: {
    "/**": ["./node_modules/@img/sharp-*/versions.json"],
  },
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "assets.coingecko.com" },
      { protocol: "https", hostname: "coin-images.coingecko.com" },
      { protocol: "https", hostname: "dd.dexscreener.com" },
      { protocol: "https", hostname: "cdn.dexscreener.com" },
      { protocol: "https", hostname: "raw.githubusercontent.com" },
      { protocol: "https", hostname: "robinhoodchain.blockscout.com" },
      { protocol: "https", hostname: "**.blockscout.com" },
      // Token logos for pump-launched assets (Cloudflare Images CDN).
      { protocol: "https", hostname: "imagedelivery.net" },
      // Token logos stored as ipfs://… are rewritten to this gateway (see lib/token-logo.ts).
      { protocol: "https", hostname: "ipfs.io" },
      { protocol: "https", hostname: "**.ipfs.io" },
      { protocol: "https", hostname: "cloudflare-ipfs.com" },
      { protocol: "https", hostname: "gateway.pinata.cloud" },
    ],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
  async redirects() {
    return [
      // /socials was renamed to /contactus; keep old links (bookmarks, in-flight
      // nav components) working with a permanent redirect.
      {
        source: "/socials",
        destination: "/contactus",
        permanent: true,
      },
      // /launches was renamed to /launchpads (the page now covers every pad,
      // not just new pairs); the /api/launches proxy did NOT move.
      {
        source: "/launches",
        destination: "/launchpads",
        permanent: true,
      },
      // Owner renames 2026-08-26. The pages moved wholesale (app/live-feed →
      // app/terminal, app/bridge-monitor → app/bridge); these keep every
      // bookmark, shared link and in-flight client nav working.
      {
        source: "/live-feed",
        destination: "/terminal",
        permanent: true,
      },
      {
        source: "/bridge-monitor",
        destination: "/bridge",
        permanent: true,
      },
      // /watchlist → /favorites (owner 2026-08-26): the sidebar and the star
      // popover already said "Favorites"; the URL and page title now agree.
      {
        source: "/watchlist",
        destination: "/favorites",
        permanent: true,
      },
    ];
  },
  experimental: {
    optimizePackageImports: ["viem", "@xyflow/react", "lucide-react"],
  },
  // Webpack-dev fallback only (turbopack ignores this): keep compiled routes
  // hot much longer than the 5-entry/60s default so revisits don't recompile.
  onDemandEntries: {
    maxInactiveAge: 60 * 60 * 1000,
    pagesBufferLength: 20,
  },
};

export default nextConfig;
