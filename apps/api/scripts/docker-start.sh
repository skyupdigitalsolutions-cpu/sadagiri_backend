#!/bin/sh
# Container entrypoint: apply pending migrations and role grants, then start the API.
# - `prisma migrate deploy` only applies committed migrations (never generates or resets) and takes an advisory
#   lock, so two containers starting together apply each migration once. It uses DIRECT_DATABASE_URL (no
#   PgBouncer) and must be the schema owner (not fc_app); see prisma.config.ts.
# - Set RUN_MIGRATIONS=false to skip it (e.g. when a release job runs migrations before rolling out).
# - `exec` replaces the shell with node, so SIGTERM from Docker reaches the API's graceful shutdown.
set -eu
if [ "${RUN_MIGRATIONS:-true}" != "false" ]; then
  echo "Applying database migrations…"
  # npm workspaces may hoist the CLI to the repository root: resolve it instead of assuming a path.
  PRISMA_CLI="$(node -p "require('node:path').join(require('node:path').dirname(require.resolve('prisma/package.json')), 'build/index.js')")"
  node "$PRISMA_CLI" migrate deploy
  # Grants for the fc_app / fc_readonly roles on any new tables (idempotent; README "Database").
  echo "Applying role grants (prisma/sql/roles.sql)…"
  node "$PRISMA_CLI" db execute --file prisma/sql/roles.sql
fi
exec node --enable-source-maps dist/server.js
