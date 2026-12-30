# Mailfit, self edition, for a server: one container runs the API, the MCP server, the background tasks and serves the
# built interface. Put it behind an HTTPS proxy (docker-compose.yml starts Caddy for that). Guide: docs/self-hosting.md.

FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:26-slim
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    MAILFIT_EDITION=self
COPY --from=build --chown=node:node /app /app
# data/: the SQLite database, uploaded images, the product email journal. Mount a volume on it.
RUN mkdir -p /app/data && chown node:node /app/data
USER node
VOLUME ["/app/data"]
EXPOSE 5310
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:5310/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node_modules/.bin/tsx", "server/index.ts"]
