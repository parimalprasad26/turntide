import type { NextConfig } from "next";
import { STATIC_SECURITY_HEADERS } from "./src/lib/security-headers";

const nextConfig: NextConfig = {
  // Cache Components / Partial Prerendering are OFF: a strict nonce-based CSP
  // needs every page rendered per request (prerendered shells can't carry the
  // nonce). Every page here is behind login anyway. See PLAN.md S4c #2.
  cacheComponents: false,
  // e2e tests run their own server next to the normal dev server.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: STATIC_SECURITY_HEADERS }];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
