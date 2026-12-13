# Builds two images from the pnpm workspace:
#   --target server : the Node chat server (runs TypeScript directly via Node's type stripping)
#   --target caddy  : Caddy serving the built web app and proxying /api to the server
# compose.yaml builds both.

FROM node:26-slim AS base
RUN npm install --global pnpm@12.29.0
WORKDIR /app

# Install dependencies from manifests only, so source edits don't bust this layer.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile

# Build the static web app.
FROM deps AS web-build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN pnpm --filter @family-ai/web build

# Server runtime: production dependencies plus TypeScript sources.
FROM base AS server
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --prod --filter @family-ai/server...
COPY packages/shared/src packages/shared/src
COPY apps/server/src apps/server/src
COPY apps/server/drizzle apps/server/drizzle
# Generated files (images, cached speech) live here, on the `appdata` volume.
# Created owned by `node` so the volume starts writable for the server.
RUN mkdir -p /data && chown node:node /data
ENV DATA_DIR=/data
USER node
WORKDIR /app/apps/server
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://localhost:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "src/index.ts"]

# Reverse proxy with automatic HTTPS, serving the web app.
FROM caddy:2 AS caddy
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=web-build /app/apps/web/dist /srv
