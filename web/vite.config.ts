import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import dotenv from "dotenv";
import { ANALYTICS, PATHS, PORTS, PRODUCT, SECURITY, THEME_STORAGE_KEY, securityHeaders } from "../shared/config";

// Listens on 127.0.0.1 only. Never start Vite with --host.
// WEB_PORT and API_PORT: other ports, read from the shell or from .env like the API server (the shell wins).
dotenv.config({ path: PATHS.envFile, quiet: true });
const webPort = Number(process.env.WEB_PORT) || PORTS.web;
const apiPort = Number(process.env.API_PORT) || PORTS.api;

export default defineConfig({
  root: "web",
  // The tab title comes from PRODUCT.name (%PRODUCT_NAME% in index.html), the theme key from THEME_STORAGE_KEY.
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "product-name",
      transformIndexHtml: (html) => html.replaceAll("%PRODUCT_NAME%", PRODUCT.name).replaceAll("%THEME_STORAGE_KEY%", THEME_STORAGE_KEY),
    },
  ],
  server: {
    host: PORTS.host,
    port: webPort,
    strictPort: true,
    // API and MCP: /v1 and /mcp proxied like /api (same addresses as in production).
    proxy: {
      "/api": `http://${PORTS.host}:${apiPort}`,
      "/v1": `http://${PORTS.host}:${apiPort}`,
      "/mcp": `http://${PORTS.host}:${apiPort}`,
      // Proxy for audience measurement (like Caddy in production): without a PostHog key, nothing calls it.
      [`${ANALYTICS.relayPath}/static`]: { target: ANALYTICS.assetsHost, changeOrigin: true, rewrite: (p) => p.slice(ANALYTICS.relayPath.length) },
      [`${ANALYTICS.relayPath}/array`]: { target: ANALYTICS.assetsHost, changeOrigin: true, rewrite: (p) => p.slice(ANALYTICS.relayPath.length) },
      [`${ANALYTICS.relayPath}/`]: { target: ANALYTICS.ingestHost, changeOrigin: true, rewrite: (p) => p.slice(ANALYTICS.relayPath.length) },
    },
  },
  // Security headers of the built interface (CSP compatible with the script-free iframe preview).
  // The development server has none: its hot reload injects an inline script.
  preview: { host: PORTS.host, port: webPort, strictPort: true, headers: securityHeaders(SECURITY.interfaceCsp, false) },
  build: { outDir: "../dist", emptyOutDir: true },
});
