import type { NextConfig } from "next";

// Security headers that do not vary per request. The Content-Security-Policy
// (nonce-based) is set in proxy.ts so scripts can be allowed per request.
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=()",
  },
];

const nextConfig: NextConfig = {
  output: "standalone",
  transpilePackages: ["@print/shared", "@print/db", "@print/geometry", "@print/server"],
  poweredByHeader: false,
  experimental: {
    // three.js and react-pdf are large; keep them out of the server bundle graph
    // where possible.
    optimizePackageImports: ["lucide-react"],
    // `pnpm dev` only: /api is rewritten to the Bun API server below, and a
    // proxied body is truncated at 10MB by default, which would cut model
    // uploads off mid-stream. In compose, nginx sends /api to the API server
    // directly and Next never sees those requests.
    proxyClientMaxBodySize: "301mb",
  },
  // Development convenience: one origin (localhost:3000) for pages and API,
  // as nginx provides in production.
  async rewrites() {
    if (process.env.NODE_ENV !== "development") return [];
    const api = process.env.API_DEV_ORIGIN ?? "http://127.0.0.1:3001";
    // Everything apps/server renders, so `pnpm dev` behaves like nginx.
    const served = ["/api/:path*", "/assets/:path*", "/", "/pricing", "/materials", "/faq", "/contact", "/find-models", "/recent-prints", "/quotation/:path*", "/admin/login"];
    return served.map((source) => ({ source, destination: `${api}${source}` }));
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
