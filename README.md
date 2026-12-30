# Family Connect API — Sadagiri Health Care

Express 5 + TypeScript + Prisma 7 (PostgreSQL 17), Redis, BullMQ and Socket.IO. The web and mobile apps are in the separate `sadagiri_frontend` repository.

> **Do not edit this repository.** It is published from the main Family Connect working folder by `scripts/publish-split.mjs`. Make changes there and publish again; commits made here block the next publish.

```
apps/
  api/              The backend: see apps/api/README.md
packages/
  contracts/        API types, enums, endpoint registry, socket events (same copy as the frontends)
  validation/       Shared Zod schemas (messages are i18n keys)
  localization/     Translations used for server-generated text
  config/           Shared TypeScript config
docs/               API conventions, deployment, decisions, specification
```

## Run it (Windows PowerShell, macOS or Linux)

Requires **Node.js 22.14.0 or later (Node 22)** and PostgreSQL 17 (Redis is optional in development).

```powershell
npm ci
copy apps/api/.env.example apps/api/.env   # fill in the database URLs and the secrets
npm run db:generate                        # Prisma client (needed before typecheck, test and build)
npm run db:deploy -w @fc/api               # apply the migrations
npm run db:seed -w @fc/api                 # development super admin + default settings
npm run dev:api                            # http://localhost:3000/api/v1, health at /health
```

Other scripts:

```powershell
npm run typecheck      # every workspace
npm test               # API tests; no database needed
npm run build:api      # apps/api/dist/server.js
docker build -f apps/api/Dockerfile -t family-connect-api .   # from the repository root
```

`npm run check:contract`, which compares the API with the apps, needs both halves and runs only in the main working folder.

More: [apps/api/README.md](apps/api/README.md) · [docs/deploy.md](docs/deploy.md) (every environment variable, first deploy, backups, checklist) · [docs/api/README.md](docs/api/README.md) (envelope, errors, headers, uploads) · [docs/api/endpoints.md](docs/api/endpoints.md) · [docs/api/realtime.md](docs/api/realtime.md).
