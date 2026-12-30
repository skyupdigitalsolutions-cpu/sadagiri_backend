#!/bin/sh
# Container entrypoint: apply pending migrations, role grants and the fc_app password, then start the API.
# Any failing step stops the start (set -e): the server never runs against a half-migrated database.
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
  # The fc_app password comes from the platform's variables (FC_APP_PASSWORD), never from a file in git.
  # Without it, set the role's password some other way before DATABASE_URL (user fc_app) can connect.
  if [ -n "${FC_APP_PASSWORD:-}" ]; then
    node dist/set-app-role-password.js
  else
    echo "FC_APP_PASSWORD is not set: the fc_app password was left unchanged"
  fi
fi
exec node --enable-source-maps dist/server.js
