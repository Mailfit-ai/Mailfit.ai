import type { LocaleCode } from "../locales.js";
import { API } from "./api.js";

// Ports, public site, legal pages, routes and public addresses of the app, the API and the MCP.

export const PORTS = {
  api: 5310,
  web: 5311,
  // The servers listen on the loopback interface only.
  host: "127.0.0.1",
  // Names under which a browser on this machine can open the interface (same loopback).
  browserHosts: ["127.0.0.1", "localhost"],
} as const;

export const PUBLIC_SITE = {
  local: "http://127.0.0.1:5312",
  production: "https://mailfit.ai",
} as const;

// Legal pages of the landing: in English only (the authoritative version), fixed addresses. Linked from the footer
// of public pages, sign-up, the account menu and the footer of the product's emails.
// termsVersion: date the pages were last updated (LEGAL_UPDATED in the landing, src/content/legal.ts), stored with
// each acceptance at sign-up (table terms_acceptances). Change it together with that value.
export const LEGAL = {
  locale: "en-US" as LocaleCode,
  hrefLang: "en",
  termsVersion: "2026-12-22",
  pages: [
    { key: "notice", path: "/legal-notice" },
    { key: "privacy", path: "/privacy-policy" },
    { key: "terms", path: "/terms" },
  ],
} as const;

export type LegalPageKey = (typeof LEGAL.pages)[number]["key"];

// Full address of a legal page: "https://mailfit.ai/en-US/terms".
export function legalUrl(landingUrl: string, key: LegalPageKey): string {
  const page = LEGAL.pages.find((p) => p.key === key)!;
  return `${landingUrl.replace(/\/+$/, "")}/${LEGAL.locale}${page.path}`;
}

// Addresses seen by the browser. Local values by default; online, environment variables replace them,
// read in one place only (server/env.ts, readRuntime):
// - PUBLIC_URL: address of the interface (accepted origin, invitation and password reset links);
// - LANDING_URL: address of the landing;
// - TRUST_PROXY: addresses of the relays (proxies) whose X-Forwarded-For header is trusted (empty = none);
// - ALLOW_PRIVATE_HOSTS: local network hosts allowed for an integration (development only);
// - AUTH_RATE_LIMIT=off: turns off the attempt limit (end-to-end tests; refused in production).
export const DEFAULT_PUBLIC_URL = `http://${PORTS.host}:${PORTS.web}`;

export const ROUTES = {
  root: "/",
  login: "/connexion",
  signup: "/inscription",
  forgot: "/mot-de-passe-oublie",
  reset: "/reinitialiser",
  invitation: "/invitation",
  app: "/app",
} as const;

export const PATHS = {
  dataDir: "data",
  dbFile: "data/app.sqlite",
  outboxDir: "data/outbox",
  envFile: ".env",
  cliLog: "data/claude-cli-calls.log",
} as const;

// The three addresses that clients paste elsewhere (browser, scripts, AI assistants). Each one is the origin
// of a host (https, no path) read from an environment variable, in one place only (server/env.ts,
// readRuntime): PUBLIC_URL, API_PUBLIC_URL, MCP_PUBLIC_URL. API and MCP empty: the app's host, which
// keeps serving /v1 and /mcp (locally, http://127.0.0.1:5311, where Vite relays both).
// On the hosted service, each dedicated host serves its own path only: the API exposes only /v1 there, the MCP only
// /mcp.
export const PUBLIC_HOSTS = {
  app: { production: "https://app.mailfit.ai" },
  api: { production: "https://api.mailfit.ai", path: API.basePath },
  mcp: { production: "https://mcp.mailfit.ai", path: API.mcpPath },
} as const;

// Address of the OpenAPI file from the announced API address (https://api.mailfit.ai/v1).
export function openapiUrlOf(apiUrl: string): string {
  return `${apiUrl}${API.openapiPath.slice(API.basePath.length)}`;
}
