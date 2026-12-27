import { existsSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

// Next.js reads .env files only from this folder. The project keeps one, in the root.
// Variables that are already set win.
const envFile = path.join(import.meta.dirname, "../../.env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  turbopack: { root: path.join(import.meta.dirname, "../..") },
  poweredByHeader: false,
  reactStrictMode: true,
  experimental: {
    // src/proxy.ts checks the same limit before the body is read. Larger forms go through /api/app.
    serverActions: { bodySizeLimit: "128kb" },
    // Next.js keeps a copy of the body while src/proxy.ts decides. It refuses anything larger.
    proxyClientMaxBodySize: "128kb",
    // The cache on disk grew to 500 MB within hours.
    turbopackFileSystemCacheForDev: false,
  },
  serverExternalPackages: ["pg", "pino"],
  // The content security policy needs a nonce per request, so src/proxy.ts sets it,
  // together with HSTS, which depends on APP_URL at run time.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};
export default config;
