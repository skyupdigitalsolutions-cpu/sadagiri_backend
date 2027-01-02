# @fc/api — Family Connect backend

> **Split repositories:** the API is in `sadagiri_backend`; the web and mobile apps are in `sadagiri_frontend`. Paths under `apps/` refer to the repository that holds that app. `npm run check:contract`, `npm run docs:api` and `CLAUDE.md` exist only in the main working folder both repositories are published from.

Read `/CLAUDE.md` first. Built so far: foundation (config, logging, envelope/errors, contract router, rate limits, Socket.IO gateway, job queue), auth, idempotency, uploads + signed file links, self-registration, app config, `/users/me`, patients, care team (`/caretakers`, `/staff/lookup`), family members, admin users, the transactional outbox, care plans, visits with their reminder and missed-visit sweep, care updates with the approval centre and concern alerts, notifications with push (console or FCM), `/staff/home`, prescriptions with audited downloads, medical records, doctor visits, alerts and emergencies, `/doctor/home`, messaging with live typing, the family dashboard, admin dashboards, reports with audited CSV export, system settings and audit logs, admin document review (ADR 0014) and the caretaker sign-in location (ADR 0016): all 123 endpoints in `packages/contracts/src/endpoints.ts`. See ADRs `0006`–`0016` in `docs/decisions/`. **Deploying: `docs/deploy.md`** (every environment variable, Docker image, first-deploy order, backups, secret rotation, pre-launch checklist).

## Running it

```powershell
cd apps/api
copy .env.example .env          # fill in the database URLs and the secrets (JWT, HASH, FILE_URL, GOV_ID_ENCRYPTION_KEY)
npx prisma migrate dev          # applies prisma/migrations (first one = before.sql + Prisma SQL + extra.sql)
npx prisma generate
npm run db:seed                 # super_admin +919000000001 / Admin@123, default settings rows (from SEED_* in .env)
npm run dev                     # http://localhost:3000/api/v1, health at /health
npm test                        # no database needed; fails if any contract endpoint is not mounted
npm run build                   # esbuild bundle → dist/server.js (inlines the TypeScript @fc/* packages)
npm run start:prod              # node --enable-source-maps dist/server.js (run from apps/api)
npm run db:seed:prod            # production seed: first super admin from PROD_SUPER_ADMIN_* + default settings
npm run db:seed:staging         # test deployment only (APP_ENV=staging): sample accounts, patients, visits; password from SAMPLE_PASSWORD
docker build -f apps/api/Dockerfile -t family-connect-api ../..   # image: migrate deploy + roles.sql, then the server
```

Providers by environment (development defaults first; production refuses them): `STORAGE_DRIVER=local|s3`, `SMS_PROVIDER=console|msg91`, `PUSH_PROVIDER=console|fcm`. Image uploads are re-encoded without EXIF and rotated upright; care-update photos get a thumbnail. Unattached uploads are deleted hourly after 24 h.

- The bundle keeps npm dependencies external (they load from `node_modules`), so deploy it with the installed workspace. File paths that must not depend on the bundle's location (local storage root) are found by walking up to the `@fc/api` package.json.

- `REDIS_URL` empty → in-memory rate limiter, key-value store, Socket.IO adapter and job runner (one process only; required in production).
- `SMS_PROVIDER=console` → OTPs and welcome SMS (with the temporary password of admin-created accounts) are written to the API log as `[DEV SMS] …`.
- Realtime events are written to `outbox_events` in the same transaction as the change and published to the Socket.IO rooms by the `outbox.publish` job (in-process without Redis, plus a 5 s sweep).
- Running admin-web and family-web side by side on `localhost`: cookies ignore the port, so both apps share one refresh cookie and signing in to one signs the other into that account on reload. Open one of them on `http://[::1]:<port>` instead.
- Uploads go to `apps/api/storage` (gitignored, `STORAGE_DRIVER=local`, development only) and are read back through short-lived signed links `GET /api/files/<token>` built on `PUBLIC_BASE_URL`.
- Endpoints marked `idempotent` in the contract replay the stored first response for a repeated `Idempotency-Key` (24 h, table `idempotency_keys`); replays carry `Idempotent-Replayed: true`.
- Routes are added only through `ContractRouter`: a path not in `packages/contracts/src/endpoints.ts` stops the app from starting, and auth + role checks come from the registry's `access`.

## What the backend must do

The backend implements **exactly** the endpoints in `packages/contracts/src/endpoints.ts` (rendered as `docs/api/endpoints.md`), with the request and response types that file names. All four frontends already call those endpoints and nothing else (`npm run check:contract` proves it). If an endpoint has to change, change the contract first; see "Changing an endpoint" in `/CLAUDE.md`.

## Database

| File | What it is |
|---|---|
| `prisma/schema.prisma` | 32 tables, 32 enums. Every enum mirrors a list in `packages/contracts`, and `npm run check:contract` fails if they drift apart |
| `prisma/sql/before.sql` | Extensions and sequences. Goes at the **top** of the first migration |
| `prisma/sql/extra.sql` | CHECKs, partial unique indexes, the visit-overlap exclusion constraint, the append-only audit trigger. Goes at the **end** of the first migration |
| `prisma/sql/roles.sql` | `fc_app` (the running API) and `fc_readonly` (reporting). Run after every `prisma migrate deploy` |
| `prisma.config.ts` | Connection URLs (Prisma 7 keeps them out of the schema) |

Tested on PostgreSQL 17: the full DDL applies cleanly, and every constraint was exercised (bad mobile, overlapping visits, a second family member, out-of-range vitals, rejection without a reason, wrong enum values, audit updates).

### First migration

```bash
cp .env.example .env              # fill in both URLs
npx prisma migrate dev --create-only --name init
# open prisma/migrations/<timestamp>_init/migration.sql:
#   paste sql/before.sql at the top, sql/extra.sql at the bottom
npx prisma migrate dev            # applies it
psql "$DIRECT_DATABASE_URL" -f prisma/sql/roles.sql
npx prisma generate               # client goes to src/generated/prisma
```

## Mapping rows to API objects

The API never returns raw Prisma rows. Each module has a serializer that turns a row into the contract type.

| Rule | Example |
|---|---|
| `id` → `_id` on every object | `{ _id: "…" }` |
| User `name` → `fullName` in `SessionUser` and profiles; `name` in `StaffMember`, `Ref` | `GET /users/me` |
| Visit `date` + `start_time`/`end_time` (IST) → ISO `start`/`end` | `"2026-12-24T03:30:00.000Z"` |
| `delayed` is computed: scheduled, and now > start + grace minutes (`settings.system.missedVisitGraceMinutes`) | `Visit.delayed` |
| Care update `bp_systolic`/`bp_diastolic` → `vitals.systolic`/`vitals.diastolic` | `VitalsRecord` |
| `reviewed_by_id` + `reviewed_at` + `rejection_*` → `review { by, at, reason, category }` | `CareUpdate.review` |
| Notification `category` is not stored: `NOTIFICATION_CATEGORY[type]` from contracts | `?category=approvals` filters by the types in that category |
| Files are never returned as storage keys. Inline images (photos, avatars, thumbnails) are short-lived signed URLs set by the serializer; documents go through `GET /prescriptions/:id/download` and `GET /medical-records/:id/download` | `{ signedUrl, expiresIn, fileName, contentType }` |
| Patient `age` is computed from `date_of_birth` | `PatientListItem.age` |
| Messages: `readBy` = participants whose `last_read_at` ≥ the message time | `Message.readBy` |
| Alerts: `timeline` = `alert_events` in time order | `Alert.timeline` |
| Role decides the shape: `GET /visits` returns `Visit` to family and admin, `StaffVisit` to care team | see `roles` and `notes` in the registry |

Fields a role must not see are left out by the serializer, not hidden by the client: families never get `internal_notes`, check-in coordinates, pending or rejected care updates, or other patients' data.

## Planned source layout (spec §6.2)

```
src/
  app.ts  server.ts
  config/        validated env, database, redis, cors, security
  common/        errors (AppError, ERROR_CODES), middleware (auth, permission, validation,
                 rate-limit, request-id, idempotency), logger (Pino + redaction), utils
  modules/       auth users patients family-relationships caretakers care-plans visits
                 care-updates approvals prescriptions doctor-visits medical-records
                 messaging notifications alerts reports files audit settings
  realtime/      Socket.IO gateway; events and rooms from packages/contracts/src/realtime.ts
  jobs/          BullMQ: visit reminders, missed visits, upload cleanup, audit retention, outbox
  generated/     Prisma client (git-ignored)
```
