# syntax=docker/dockerfile:1.7
# Family Connect API. Build from the repository root (the API uses the workspace packages):
#   docker build -f apps/api/Dockerfile -t family-connect-api .
#   docker run --env-file api.env -p 3000:3000 family-connect-api
# Every setting comes from the environment (docs/deploy.md); nothing secret is baked into the image.
# No BuildKit cache mounts: Railway accepts them only with the service ID hard-coded in the mount id.

# 22.14.0 or later: argon2's prebuilt Linux binary crashes on 22.12.0 and npm ci then tries to compile it, which
# the slim image can't (no Python or build tools, on purpose). Keep this on Node 22 (package.json engines).
ARG NODE_VERSION=22.24.0

# ── base: Debian slim + OpenSSL (Prisma's migration engine) and CA certificates (S3, FCM, MSG91 over TLS)
FROM node:${NODE_VERSION}-bookworm-slim AS base
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false

# ── manifests: every workspace's package.json (npm ci checks the lockfile against all of them)
FROM base AS manifests
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY packages/config/package.json packages/config/
COPY packages/contracts/package.json packages/contracts/
COPY packages/localization/package.json packages/localization/
COPY packages/validation/package.json packages/validation/

# ── build: all API dependencies (Linux builds of sharp, argon2 and esbuild from the lockfile), Prisma client
#    generation, esbuild bundle (dist/server.js, dist/seed-prod.js, dist/seed-staging.js, dist/set-app-role-password.js)
FROM manifests AS build
RUN npm ci -w @fc/api
COPY packages/config packages/config
COPY packages/contracts packages/contracts
COPY packages/localization packages/localization
COPY packages/validation packages/validation
COPY apps/api apps/api
WORKDIR /app/apps/api
# prisma.config.ts reads DIRECT_DATABASE_URL; generate never connects, so a placeholder is enough here.
RUN DIRECT_DATABASE_URL=postgresql://build:build@localhost:5432/build npx prisma generate \
  && npm run build

# ── prod-deps: runtime dependencies only (includes the prisma CLI for `migrate deploy`)
FROM manifests AS prod-deps
RUN npm ci -w @fc/api --omit=dev \
  && mkdir -p apps/api/node_modules \
  && rm -rf packages

# ── runtime: non-root, only what running and migrating need
FROM base AS runtime
ENV NODE_ENV=production PORT=3000
COPY --from=prod-deps --chown=node:node /app/node_modules /app/node_modules
COPY --from=prod-deps --chown=node:node /app/apps/api/node_modules /app/apps/api/node_modules
WORKDIR /app/apps/api
COPY --chown=node:node apps/api/package.json apps/api/prisma.config.ts ./
COPY --chown=node:node apps/api/prisma ./prisma
COPY --chown=node:node apps/api/scripts/docker-start.sh ./scripts/docker-start.sh
COPY --from=build --chown=node:node /app/apps/api/dist ./dist
USER node
EXPOSE 3000
# /health answers 200 only when the database responds (503 while draining on shutdown).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# tini forwards SIGTERM to the start script, which execs node (graceful shutdown in src/server.ts).
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "./scripts/docker-start.sh"]
