# Deploying Family Connect

> **Split repositories:** the API is in `sadagiri_backend`; the web and mobile apps are in `sadagiri_frontend`. Paths under `apps/` refer to the repository that holds that app. `npm run check:contract`, `npm run docs:api` and `CLAUDE.md` exist only in the main working folder both repositories are published from.

Production is configured **only through environment variables**: no code changes, and development keeps working with the defaults in the committed `.env.example` / `.env.development` files. Host names below (`sadagirihealthcare.com`, `api-staging…`) are examples; replace them with the real ones. Decisions behind this setup: ADR `docs/decisions/0013-production-providers-and-deployment.md`.

| Piece | Runs on | Built from |
|---|---|---|
| API (REST + Socket.IO + jobs) | any container host (Docker image) | `apps/api/Dockerfile` |
| PostgreSQL 17 | Supabase (or any managed PostgreSQL 17) | `apps/api/prisma` migrations + `prisma/sql/roles.sql` |
| Redis 7 | managed Redis (rate limits, Socket.IO adapter, BullMQ) | n/a |
| File storage | private S3-compatible bucket (Supabase Storage S3 endpoint) | n/a |
| SMS | MSG91 (DLT-registered templates) | n/a |
| Push | Firebase Cloud Messaging HTTP v1 | n/a |
| admin-web, family-web | Cloudflare Pages | `npm run build:admin`, `npm run build:family` |
| care-mobile, family-mobile | EAS Build → Play Store / App Store | `apps/*/eas.json` |

---

## 1. Environment variables

### 1.1 API (`apps/api`)

The API validates everything at start-up and refuses to start with a list of all problems. In `NODE_ENV=production` it also refuses: local disk storage, console SMS, console push, a missing `REDIS_URL`, and any `CORS_ORIGINS` or `PUBLIC_BASE_URL` that isn't `https://`.

**Required in production** = the API won't start in production without it (or without a non-default value).

#### Runtime

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `NODE_ENV` | yes | `production` turns on the production checks above, secure cookies and JSON logs. The image sets it. | `production` |
| `PORT` | no (3000) | HTTP port inside the container | `3000` |
| `LOG_LEVEL` | no (`info`) | Pino level: `fatal` `error` `warn` `info` `debug` `trace` `silent` | `info` |
| `TRUST_PROXY` | yes, behind a proxy | Number of proxy hops in front of the API. Used for the client IP (rate limits, audit log). With one load balancer: `1`. Never higher than the real number of proxies. | `1` |
| `SHUTDOWN_TIMEOUT_SECONDS` | no (25) | Longest a graceful shutdown may take after SIGTERM. Keep below the platform's stop timeout (Docker's default is 10 s: run with `--stop-timeout 30`). | `25` |
| `RUN_MIGRATIONS` | no (`true`) | Container only. `false` skips `prisma migrate deploy` + `roles.sql` at start (when a release job runs them). | `true` |

#### Database and Redis

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `DATABASE_URL` | yes | Connection used by the running API, **as the `fc_app` role** (it can't change or delete audit logs). Supabase: the transaction pooler, port 6543, `?pgbouncer=true`. | `postgresql://fc_app.abcd:•••@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?pgbouncer=true` |
| `DIRECT_DATABASE_URL` | yes (container start, seed) | Connection for `prisma migrate deploy`, `roles.sql` and the production seed, **as the schema owner** (`postgres`). No PgBouncer: Supabase session pooler (5432) or the direct host. | `postgresql://postgres.abcd:•••@aws-0-ap-south-1.pooler.supabase.com:5432/postgres` |
| `REDIS_URL` | yes | Redis 7. Rate limits, OTP store, Socket.IO adapter (several API instances), BullMQ queue. Use `rediss://` for TLS. | `rediss://default:•••@redis.example.com:6380` |

#### Web clients

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `CORS_ORIGINS` | yes | Comma-separated browser origins allowed to call the API with cookies: the two Pages sites (and their custom domains). https only. Mobile apps don't need an entry. | `https://admin.sadagirihealthcare.com,https://family.sadagirihealthcare.com` |
| `PUBLIC_BASE_URL` | yes | The API's public https origin. Signed file links of the local driver are built on it; also used in links the API generates. | `https://api.sadagirihealthcare.com` |
| `REFRESH_COOKIE_NAME` | no (`fc_rt`) | Name of the HttpOnly refresh cookie (SameSite=Strict, Secure). Admin and family sites must be on the same registrable domain as the API (`*.sadagirihealthcare.com`) for the cookie to be sent. | `fc_rt` |

#### Secrets

Generate each with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` (the encryption key: `randomBytes(32).toString('base64')`). Store them in the host's secret store and in the team password manager. See §5 before ever changing one.

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `JWT_ACCESS_SECRET` | yes | Signs 15-minute access tokens (HS256). ≥ 32 chars. | `t3J…(64 chars)` |
| `JWT_RESET_SECRET` | yes | Signs password-reset tokens issued after OTP verification. ≥ 32 chars, different from the above. | `Qm9…` |
| `HASH_SECRET` | yes | HMAC key for OTP digests, rate-limit keys, idempotency fingerprints **and the stored government-ID duplicate hashes**. ≥ 32 chars. | `x8Z…` |
| `FILE_URL_SECRET` | yes | HMAC key for signed file links (local driver). ≥ 32 chars. | `Lp2…` |
| `GOV_ID_ENCRYPTION_KEY` | yes | AES-256-GCM key for government ID numbers: exactly 32 bytes, base64. **Losing it makes stored ID numbers unreadable; back it up separately.** | `q1w2…=` (44 chars) |

#### Sessions

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `JWT_ACCESS_TTL_SECONDS` | no (900) | Access-token lifetime | `900` |
| `REFRESH_TTL_DAYS` | no (7) | Session lifetime without "remember me" | `7` |
| `REFRESH_TTL_REMEMBER_DAYS` | no (30) | Session lifetime with "remember me" | `30` |

#### File storage

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `STORAGE_DRIVER` | yes: `s3` | `local` (apps/api/storage, development only, refused in production) or `s3` | `s3` |
| `S3_ENDPOINT` | yes for Supabase | S3-compatible endpoint. Empty = AWS S3. Supabase: Project Settings → Storage → S3 connection. | `https://abcdefghijkl.supabase.co/storage/v1/s3` |
| `S3_REGION` | yes | The bucket's region (Supabase: the project region) | `ap-south-1` |
| `S3_BUCKET` | yes | A **private** bucket (no public access). The API uploads server-side and hands out presigned GET URLs. | `family-connect-prod` |
| `S3_ACCESS_KEY_ID` | yes | S3 access key (Supabase: Storage → S3 access keys) | `3f1c…` |
| `S3_SECRET_ACCESS_KEY` | yes | Its secret | `9a7e…` |
| `S3_FORCE_PATH_STYLE` | no (`true`) | Path-style URLs (`https://host/bucket/key`). Supabase and MinIO need `true`; AWS works with either. | `true` |
| `FILE_URL_TTL_SECONDS` | no (300) | Lifetime of signed download links (local tokens and S3 presigned URLs) | `300` |
| `STORAGE_LOCAL_DIR` | no | Local driver only | `storage` |

#### SMS (MSG91)

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `SMS_PROVIDER` | yes: `msg91` | `console` writes OTPs to the log (development; refused in production) | `msg91` |
| `MSG91_AUTH_KEY` | yes | MSG91 API auth key | `412345A…` |
| `MSG91_OTP_TEMPLATE_ID` | yes | MSG91 id of the OTP template. Create it in MSG91 → OTP with the **DLT template id** (DLT_TE_ID) and sender id approved on the DLT portal; the text contains `##OTP##`. | `6650a1b2c3d4e5f6a7b8c9d0` |
| `MSG91_WELCOME_TEMPLATE_ID` | yes | MSG91 Flow template for accounts created by an admin, with variables `##name##` and `##password##`, linked to its DLT template id. | `6650a1b2c3d4e5f6a7b8c9d1` |
| `MSG91_MAX_ATTEMPTS` | no (3) | Attempts per SMS for network errors, timeouts, 429 and 5xx (other errors fail at once) | `3` |

#### Push (FCM)

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `PUSH_PROVIDER` | yes: `fcm` | `console` writes pushes to the log (development; refused in production) | `fcm` |
| `FCM_SERVICE_ACCOUNT_JSON` | yes | The Firebase service account key file (JSON), raw or base64. Firebase console → Project settings → Service accounts → Generate new private key. The account needs the role *Firebase Cloud Messaging API Admin*. | `eyJ0eXBlIjoic2VydmljZV9hY2NvdW50Ii…` (base64) |

#### Seeds and contacts

| Variable | Required in production | What it is | Example |
|---|---|---|---|
| `PROD_SUPER_ADMIN_MOBILE` | first deploy | First super admin's mobile, E.164 | `+919812345678` |
| `PROD_SUPER_ADMIN_NAME` | first deploy | Their name | `Operations Lead` |
| `PROD_SUPER_ADMIN_PASSWORD` | first deploy, then **remove** | Initial password: ≥ 12 chars, upper + lower case, digit, symbol; never a development or example password | (generated, password manager) |
| `SEED_CONTACT_ADMIN_DESK` | no | Admin desk number shown in the apps (GET /app/config); written when the settings row is created, editable later in System Settings | `+918012345600` |
| `SEED_CONTACT_HELPLINE` | no | Helpline number, same | `+918012345678` |
| `SEED_CONTACT_EMERGENCY` | no (108) | Emergency number, same | `108` |
| `SEED_SUPER_ADMIN_*` | never | Development seed only (`npm run db:seed`); it resets that user's password on every run and refuses `NODE_ENV=production` | n/a |

### 1.2 Web apps (Cloudflare Pages)

Set per environment in each Pages project (Settings → Environment variables, separately for *Production* and *Preview*). They are **build-time** values: change one, then redeploy. They override `.env.production`, and the build turns them into the CSP in `_headers`.

| Variable | Required | What it is | Example |
|---|---|---|---|
| `VITE_API_BASE_URL` | yes | Absolute API URL including `/api/v1` (Pages can't proxy `/api`; the build warns when it is relative) | `https://api.sadagirihealthcare.com/api/v1` |
| `VITE_SOCKET_URL` | no (API origin) | Socket.IO origin, if different from the API | `https://api.sadagirihealthcare.com` |
| `VITE_FILES_ORIGINS` | yes with S3 | Comma-separated origins of presigned download URLs, allowed in the CSP for images, PDFs and downloads. Supabase: the project origin. | `https://abcdefghijkl.supabase.co` |
| `VITE_USE_MOCKS` | no (`false` in production builds) | `true` builds the demo with in-browser mocks. Never in production. | `false` |
| `NODE_VERSION` | yes | Node for the Pages build | `22` |

Pages project settings (both apps; the build runs from the repository root, so workspaces resolve):

| | admin-web | family-web |
|---|---|---|
| Build command | `npm ci && npm run build:admin` | `npm ci && npm run build:family` |
| Build output directory | `apps/admin-web/dist` | `apps/family-web/dist` |
| Custom domain (example) | `admin.sadagirihealthcare.com` | `family.sadagirihealthcare.com` |

The build writes into `dist/`: `_redirects` (`/* /index.html 200`, client-side routes), `_headers` (CSP, HSTS, nosniff, frame denial, referrer and permissions policies, long caching for `/assets/*`, `no-cache` for `index.html`), and removes `mockServiceWorker.js`. Source: `scripts/vite-cloudflare-pages.ts`. CSP in short: scripts only from the site itself; connections to the site, the API, `wss://` on the socket origin, and the file origins; images, frames and media from those plus `data:`/`blob:`; no plugins, no framing of the site.

### 1.3 Mobile apps (EAS)

`eas.json` (in `apps/care-mobile` and `apps/family-mobile`) sets the public values per build profile; secrets go in EAS environment variables (`eas env:create`, visibility *secret*, type *file* for the Firebase files).

| Variable | Where | development | preview | production |
|---|---|---|---|---|
| `EXPO_PUBLIC_USE_MOCKS` | eas.json | `true` | `false` | `false` |
| `EXPO_PUBLIC_API_BASE_URL` | eas.json | (unset: app.json `extra`) | `https://api-staging.sadagirihealthcare.com/api/v1` | `https://api.sadagirihealthcare.com/api/v1` |
| `EXPO_PUBLIC_SOCKET_URL` | eas.json | (unset) | `https://api-staging.sadagirihealthcare.com` | `https://api.sadagirihealthcare.com` |
| `APP_ENV` | eas.json | `development` | `preview` | `production` |
| `GOOGLE_SERVICES_JSON` | EAS env, **file** | optional | yes (for push) | yes |
| `GOOGLE_SERVICE_INFO_PLIST` | EAS env, **file** | n/a | see §4.3 | see §4.3 |
| `EAS_PROJECT_ID` | EAS env (plain) | yes | yes | yes |

Each app also commits `.env.production` with the production URLs (used by local release exports); a value set in the eas.json profile wins over it, which is how *preview* builds reach staging. `EXPO_PUBLIC_*` values are compiled into the app and visible to anyone: never put secrets in them. Local development (`npm run dev:care`) still reads `.env`/shell values exactly as before.

App identity (app.json, checked):

| | care-mobile | family-mobile |
|---|---|---|
| Name | Sadagiri Care Team | Sadagiri Family Connect |
| Android package / iOS bundle id | `com.sadagirihealthcare.familyconnect.caretaker` | `com.sadagirihealthcare.familyconnect.family` |
| Scheme | `sadagiricare` | `sadagirifamily` |
| Version | `1.0.0` (user-visible; bump in app.json for each store release) | `1.0.0` |
| Build numbers | `appVersionSource: remote`: EAS keeps `versionCode`/`buildNumber` and increments them on every production build (`autoIncrement`); app.json's `1` is only the starting value | same |
| Runtime version | `policy: appVersion`: an EAS Update reaches only builds with the same version | same |
| Update channels | `development`, `preview`, `production` (one per profile) | same |

---

## 2. First deploy, in order

Do it once for **staging**, run the pre-launch checklist (§6) there, then repeat for production.

1. **Database.** Create the Supabase project (region `ap-south-1`, Mumbai). Note the session-pooler (5432) and transaction-pooler (6543) connection strings. Enable point-in-time recovery if the plan allows (§4).
2. **Roles.** As `postgres`, create the app role's password, then apply the grants:
   ```sql
   -- psql "$DIRECT_DATABASE_URL"
   \i apps/api/prisma/sql/roles.sql          -- creates fc_app and fc_readonly (LOGIN, no password yet)
   ALTER ROLE fc_app PASSWORD '<generated>';  -- goes into DATABASE_URL
   ALTER ROLE fc_readonly PASSWORD '<generated>';
   ```
   With Supabase's pooler the user name becomes `fc_app.<project-ref>`.
3. **Migrate.** `cd apps/api; npx prisma migrate deploy` (with `DIRECT_DATABASE_URL` set), then `roles.sql` again so the new tables get their grants. The container does both on every start (`RUN_MIGRATIONS`), so this step can also be the first container start.
4. **Production seed.** Creates the first super admin and the default settings, nothing else:
   ```bash
   docker run --rm --env-file api.env family-connect-api node dist/seed-prod.js
   # or from a checkout: npm run db:seed:prod -w @fc/api
   ```
   Re-running it is safe: an existing super admin is left as is (the password is never reset). **The contract has no "must change password" flag**, so the first sign-in can't force a change: sign in to admin-web straight away, change the password (Settings → Profile), then delete `PROD_SUPER_ADMIN_PASSWORD` from the environment.
5. **Storage, SMS, push.** Create the private bucket and S3 keys; the MSG91 templates (§4.4); the Firebase project and service account (§4.3).
6. **API.** Build and run the image:
   ```bash
   docker build -f apps/api/Dockerfile -t family-connect-api .      # from the repository root
   docker run -d --name fc-api --env-file api.env -p 3000:3000 --stop-timeout 30 family-connect-api
   curl -fsS https://api.sadagirihealthcare.com/health              # {"status":"ok","db":"up","redis":"up"}
   ```
   Put it behind TLS (load balancer or the platform's https), set `TRUST_PROXY=1`, and make sure the proxy forwards WebSocket upgrades on `/socket.io`. Several instances are fine (Redis adapter, BullMQ, advisory locks); the image runs as the non-root `node` user, and its health check calls `/health`.
7. **Web.** Create the two Pages projects (§1.2), set the variables, deploy, attach the custom domains. Add both origins to the API's `CORS_ORIGINS` and restart the API.
8. **Mobile.** In each app folder: `eas init` (store `EAS_PROJECT_ID`), `eas env:create` for the Firebase files, `eas build --profile preview` for testers, then `eas build --profile production` and `eas submit`.

Later deploys: build and roll out the new image (it migrates on start); redeploy Pages; mobile only when native code or app.json changed (otherwise `eas update --channel production`).

---

## 3. What runs where in the API process

- `/health`: 200 only when the database answers within 3 s; 503 when it doesn't, or while the process is shutting down (so the load balancer stops sending traffic).
- Graceful shutdown on SIGTERM (`src/server.ts`): `/health` turns 503, the visit sweep and upload cleanup stop, the HTTP server stops accepting connections and closes idle ones, Socket.IO disconnects clients, in-flight requests finish, the job worker finishes its running jobs, then Redis and the database disconnect. After `SHUTDOWN_TIMEOUT_SECONDS` it exits anyway.
- Jobs (BullMQ with Redis): outbox publishing, visit reminders and missed visits (every minute), **upload cleanup (hourly: uploads never attached to a record within 24 h are deleted: row first, then the object and its thumbnail)**, SMS, push.
- Photos: EXIF metadata (including GPS: these are patients' homes) is stripped and the image is rotated upright before storing; care-update photos also get a 320 px JPEG thumbnail.

---

## 4. Providers

### 4.1 Storage (S3-compatible)

- Private bucket; the API is the only writer (server-side upload after type, size and content checks) and the only signer. Downloads are presigned GET URLs valid for `FILE_URL_TTL_SECONDS` with the right content type and `Content-Disposition` (images inline, everything else as an attachment). No bucket CORS rule is needed.
- Supabase: Storage → New bucket (Public **off**) → Settings → S3 access keys. **Verify on staging** that presigned GETs from the S3 endpoint honour `response-content-disposition` (open a prescription PDF and a photo from both web apps).
- `VITE_FILES_ORIGINS` on both Pages projects must contain the S3 origin, or the CSP blocks images and PDFs.

### 4.2 Redis

Managed Redis 7 with TLS and a password. No persistence is required for correctness (the outbox lives in PostgreSQL), but AOF keeps queued pushes across a Redis restart.

### 4.3 Push (Firebase Cloud Messaging)

1. Firebase project → add two **Android** apps with the package names above → download each `google-services.json` → `eas env:create --name GOOGLE_SERVICES_JSON --type file --visibility secret` in each app folder (app.config.ts passes it to the build). Without it the app builds, but can't get an FCM token, and push stays off.
2. Service account key → `FCM_SERVICE_ACCOUNT_JSON` on the API (`PUSH_PROVIDER=fcm`).
3. The apps register with `getDevicePushTokenAsync()` after sign-in (`src/shell/push.ts`), which on Android is the FCM registration token, and create their Android channels (care-mobile: `alerts` (max importance: emergencies, concerns, missed visits), `visits`, `approvals`, `messages`; family-mobile: `care_updates`, `visits`, `prescriptions`, `messages`, `account`). The API picks the channel per notification type (`pushChannel` in `packages/contracts/src/push.ts`) and sends urgent types with high priority. Tokens FCM reports as unregistered or invalid are deleted.
4. **iOS: open item before an iOS release.** On iOS `getDevicePushTokenAsync()` returns an **APNs** device token, which FCM HTTP v1 can't address. The API keeps such tokens but skips them (logged once). Before shipping on iOS, either add `@react-native-firebase/messaging` to both apps to register FCM tokens (then upload `GoogleService-Info.plist` as `GOOGLE_SERVICE_INFO_PLIST` and the APNs key to Firebase), or add a direct APNs provider to the API. Android is complete.

### 4.4 SMS (MSG91 + DLT)

1. On the DLT portal (as the registered entity): register the sender id (header) and two content templates, e.g.
   - OTP: `{#var#} is your Family Connect verification code. It expires in 10 minutes. - Sadagiri Health Care`
   - Welcome: `Welcome to Family Connect, {#var#}. Sign in with your mobile number and the temporary password {#var#}, then change it. - Sadagiri Health Care`
2. In MSG91: add the sender id, then create the OTP template (with `##OTP##`) and the Flow template (with `##name##`, `##password##`), entering each **DLT template id**. Put MSG91's template ids in `MSG91_OTP_TEMPLATE_ID` / `MSG91_WELCOME_TEMPLATE_ID`.
3. The API retries network errors, timeouts, 429 and 5xx (`MSG91_MAX_ATTEMPTS`), treats a response without `"type":"success"` as a failure, and never logs the OTP, the password or the full mobile number. SMS jobs run once and are deleted from Redis whatever the outcome.

---

## 5. Backups and restore

| What | How | Kept | Restore drill |
|---|---|---|---|
| PostgreSQL | Supabase daily backups, plus point-in-time recovery where the plan allows. **And** our own nightly logical dump: `pg_dump --format=custom --no-owner "$DIRECT_DATABASE_URL" > fc-$(date +%F).dump`, encrypted (`age`/`gpg`) and copied to storage outside Supabase | 30 daily, 12 monthly | Monthly, into staging |
| Files (bucket) | Nightly `rclone sync` (or `aws s3 sync --endpoint-url $S3_ENDPOINT`) from the production bucket to a bucket at a second provider | 30 days of deleted versions on the copy | Quarterly: restore a sample and open it in the apps |
| Secrets | Team password manager (two owners). `GOV_ID_ENCRYPTION_KEY` also offline (sealed envelope / hardware key): without it government ID numbers can't be decrypted | Permanently | When rotating |
| Redis | Not backed up: rate limits, OTPs and the job queue are short-lived; realtime events are re-published from the PostgreSQL outbox | n/a | n/a |

Targets: lose at most 24 h of data without PITR (minutes with PITR); be back within 4 h.

**Restore the database:**
1. Stop writes: scale the API to 0 (or set the load balancer to maintenance).
2. Supabase dashboard → Backups → restore (or PITR to a timestamp). From our own dump: into an empty database, `pg_restore --no-owner --no-privileges --dbname "$DIRECT_DATABASE_URL" fc-YYYY-MM-DD.dump` (the dump carries the schema, extensions, triggers and the migration history, so don't run `migrate deploy` first). Start the API with `RUN_MIGRATIONS=true` afterwards so any newer migrations apply.
3. Run `prisma/sql/roles.sql` (grants) and re-set the role passwords if the roles were recreated.
4. Start one API instance; check `/health`, sign in as an admin, open a patient, a care update photo and a prescription PDF.
5. Scale back up. Files uploaded after the backup point exist in the bucket without rows (unreachable and harmless); rows whose object is missing show a broken image (404 from the signed URL): restore those objects from the bucket copy.

The audit log table is append-only for `fc_app`: restores must run as `postgres`.

---

## 6. Rotating secrets

General method: create the new value, update it in the secret store, roll out API instances one by one (rolling restart), then revoke the old value. Rotate immediately if a secret may have leaked; otherwise yearly.

| Secret | Effect of rotating | Steps |
|---|---|---|
| `JWT_ACCESS_SECRET` | Access tokens in use stop working; apps refresh silently with their session (no sign-out) | Replace, rolling restart |
| `JWT_RESET_SECRET` | Password resets in progress must restart from the OTP step | Replace, rolling restart |
| `FILE_URL_SECRET` | Open file links (≤ 5 min) expire early; apps fetch new ones | Replace, rolling restart |
| `HASH_SECRET` | Pending OTPs and rate-limit windows reset, **and duplicate detection for existing government IDs stops matching** | Don't rotate without a re-hash: decrypt each `users.government_id_encrypted` with `GOV_ID_ENCRYPTION_KEY` and recompute `government_id_hash` with the new key in one maintenance window (script not built yet) |
| `GOV_ID_ENCRYPTION_KEY` | Stored ID numbers become unreadable | Only if compromised: maintenance window, re-encrypt every row with the new key (script not built yet), keep the old key until verified |
| Database role passwords | Connections with the old password fail on reconnect | `ALTER ROLE fc_app PASSWORD '…'`, update `DATABASE_URL`, rolling restart. Owner password: Supabase → Database settings, update `DIRECT_DATABASE_URL` |
| `REDIS_URL` password | Rate limits/OTPs reset if Redis is replaced | Add the new password (ACL), update, rolling restart, remove the old |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | None if done in order | Create a second key, update, rolling restart, delete the old key |
| `FCM_SERVICE_ACCOUNT_JSON` | None if done in order | Google Cloud → IAM → Service accounts → Keys → add key, update, rolling restart, delete the old key |
| `MSG91_AUTH_KEY` | SMS fails between regeneration and restart if MSG91 revokes at once | Create an additional auth key in MSG91 if available; otherwise regenerate in a quiet hour and restart at once |
| `PROD_SUPER_ADMIN_PASSWORD` | n/a | Must not stay in the environment after the first sign-in |
| Firebase `google-services.json` | n/a (not secret, identifies the app) | Re-upload as EAS file variable if the Firebase app changes |

A single user's sessions end when their password is changed (other devices are signed out) or their account is deactivated.

---

## 7. Pre-launch checklist

**Infrastructure**
- [ ] Staging fully deployed with the same image and settings as production; this checklist passed on staging first
- [ ] PostgreSQL 17, region Mumbai; PITR or daily backups on; our own nightly dump running and one restore drill done
- [ ] `fc_app` used by the API (`DATABASE_URL`), owner only in `DIRECT_DATABASE_URL`; `UPDATE audit_logs` as `fc_app` fails
- [ ] Redis with TLS and password; `/health` shows `"redis":"up"`
- [ ] API behind https with WebSocket upgrades; `TRUST_PROXY` matches the proxy count; container stop timeout ≥ 30 s
- [ ] Two API instances: realtime messages reach users connected to the other instance
- [ ] Logs collected (JSON), alert on 5xx rate and on `/health` failures

**Configuration**
- [ ] All production variables set (§1.1); the API starts without "Invalid environment configuration"
- [ ] `CORS_ORIGINS` contains exactly the two Pages origins; `PUBLIC_BASE_URL` is the https API origin
- [ ] `PROD_SUPER_ADMIN_PASSWORD` removed after the first sign-in; the super admin changed the password; a second admin account exists
- [ ] System Settings reviewed (approval SLA, reminders, missed-visit grace, check-in radius) and support contacts filled in
- [ ] No `SEED_SUPER_ADMIN_*`, no `VITE_USE_MOCKS=true`, no `EXPO_PUBLIC_USE_MOCKS=true` anywhere in production

**Providers**
- [ ] Bucket is private (an unsigned object URL returns 400/403); photo upload → thumbnail shown in the approval centre and the family feed; prescription PDF downloads
- [ ] A phone photo with location: the stored file has no GPS/EXIF (`exiftool` on the downloaded original shows none)
- [ ] OTP SMS arrives on Jio, Airtel, Vi and BSNL numbers; the welcome SMS arrives for an admin-created account; no OTP in the API logs
- [ ] Android push: a care update approval reaches the family app; an emergency reaches the doctor on the high-importance channel; uninstalling the app removes its token after the next push
- [ ] iOS push: decision taken for §4.3 item 4 before any iOS release

**Web**
- [ ] Both sites load on their custom domains; deep links (e.g. `/patients/…`) work after a reload
- [ ] Browser console shows no CSP violations while using login, dashboard, photos, PDF preview, messages (socket), reports download
- [ ] securityheaders.com grade A for both sites; `mockServiceWorker.js` returns the SPA page, not the worker

**Mobile**
- [ ] `eas build --profile preview` installed on test phones against staging; sign-in, visit check-in (GPS), care update with photos, messages, push all work
- [ ] Production builds use the production API (Profile shows the version; network calls go to `api.…`)
- [ ] Store listings, privacy policy URL, data-safety form (location, photos, health data) completed

**Data and security**
- [ ] `npm run check:contract` 0 problems, `npm run typecheck`, API tests all green on the release commit
- [ ] Upload cleanup ran (log line "stale uploads removed" or no stale uploads) and the visit sweep is running (reminders arrive)
- [ ] Rate limits verified (OTP: repeated requests return 429)
- [ ] Audit log records sign-ins, approvals and prescription downloads
- [ ] Secrets stored in the password manager with two owners; `GOV_ID_ENCRYPTION_KEY` backed up offline
