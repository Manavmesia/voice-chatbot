import type { NextConfig } from "next";

const backendUrl = process.env.BACKEND_URL ?? "http://localhost:8000";

// The browser also connects straight to the backend WebSocket. Both values are
// fixed at build time, like the rest of this file.
const wsOrigin = new URL(process.env.NEXT_PUBLIC_WS_BASE ?? "ws://localhost:8000").origin;
// Next.js needs inline scripts (no nonce on static pages) and, in development, eval.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  `connect-src 'self' ${wsOrigin}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const nextConfig: NextConfig = {
  // Enable standalone output for Docker / self-hosted deployments.
  // Creates a minimal .next/standalone directory with all dependencies bundled.
  output: "standalone",

  poweredByHeader: false,

  // Uploads pass through the /api proxy, whose defaults are too small for them:
  // indexing a large PDF takes minutes (default timeout 30s), and several files
  // of up to 50 MB each exceed the default 10 MB body limit.
  experimental: { proxyTimeout: 10 * 60 * 1000, proxyClientMaxBodySize: "200mb" },

  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "microphone=(self), camera=(), geolocation=()" },
        ],
      },
    ];
  },

  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${backendUrl}/api/:path*`,
      },
      {
        source: "/ws/:path*",
        destination: `${backendUrl}/ws/:path*`,
      },
    ];
  },
};

export default nextConfig;
