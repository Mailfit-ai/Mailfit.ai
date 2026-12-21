import { PORTS } from "./addresses.js";
import { API } from "./api.js";

// Deployment on a server.

// One machine, one Node process (SQLite database and scheduled tasks inside the process: never two
// instances). An HTTPS proxy relays to the process the paths below; everything else is the interface
// (dist/, fallback to index.html), served by the proxy or by the process itself (INTERFACE_FILES).
// Self edition: docs/self-hosting.md.
export const DEPLOY = {
  // Health check, without authentication (database reachable).
  healthPath: "/api/health",
  // Prefixes relayed to the Node process: the interface API (unsubscribe, webhooks, images and Better Auth
  // included), the public API and the MCP server.
  proxiedPrefixes: ["/api", API.basePath, API.mcpPath],
  // Streamed responses (MCP): never compressed or buffered by the relay.
  streamingPrefixes: [API.mcpPath],
  // Fingerprinted files produced by Vite: kept for one year. index.html and the rest: always revalidated.
  assetsPath: "/assets",
  assetsCacheSeconds: 31_536_000,
  // Trusted relay (TRUST_PROXY): Caddy, on the same machine.
  proxyAddress: PORTS.host,
} as const;

// Self edition on a server: the built interface served by the Node process itself (server/http/interface.ts).
export const INTERFACE_FILES = {
  // Output of `npm run build`, relative to the working directory.
  distDir: "dist",
  types: {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".txt": "text/plain; charset=utf-8",
    ".webmanifest": "application/manifest+json",
  } as Record<string, string>,
} as const;
