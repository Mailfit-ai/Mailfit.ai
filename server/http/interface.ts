import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { DEPLOY, INTERFACE_FILES, SECURITY, securityHeaders } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";

// Self edition on a server (EDITION_CAPABILITIES.servesInterface, production): the Node process serves the built
// interface (`npm run build`, dist/) next to /api, /v1 and /mcp. A file that exists is served, any other address of
// the interface gets index.html (the routes of the application); the API prefixes keep their own "not found".
// Registered by server/index.ts after buildApp, as the app's "not found" handler: it adds no route.

const TYPES: Record<string, string> = INTERFACE_FILES.types;

function isApiPath(url: string): boolean {
  return DEPLOY.proxiedPrefixes.some((p) => url === p || url.startsWith(`${p}/`) || url.startsWith(`${p}?`));
}

// The file under dist/ for an address, or null (outside dist/, a folder, missing).
function fileFor(dist: string, url: string): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(url.split("?")[0]);
  } catch {
    return null;
  }
  const file = path.resolve(dist, `.${rel}`);
  if (file !== dist && !file.startsWith(`${dist}${path.sep}`)) return null;
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

export function serveInterface(app: FastifyInstance, distDir: string, https: boolean): boolean {
  const dist = path.resolve(distDir);
  const index = path.join(dist, "index.html");
  if (!fs.existsSync(index)) return false;
  const headers = securityHeaders(SECURITY.interfaceCsp, https);
  app.setNotFoundHandler((req, reply) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || isApiPath(req.url)) return reply.status(404).send({ error: ERR.notFound });
    const found = fileFor(dist, req.url);
    // A missing fingerprinted file is a stale page asking for an old build: never index.html in its place.
    if (!found && req.url.startsWith(`${DEPLOY.assetsPath}/`)) return reply.status(404).send({ error: ERR.notFound });
    const file = found ?? index;
    const fingerprinted = file !== index && req.url.startsWith(`${DEPLOY.assetsPath}/`);
    for (const [k, v] of Object.entries(headers)) reply.header(k, v);
    reply.header("Cache-Control", fingerprinted ? `public, max-age=${DEPLOY.assetsCacheSeconds}, immutable` : "no-cache");
    reply.type(TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream");
    return reply.send(fs.createReadStream(file));
  });
  return true;
}
