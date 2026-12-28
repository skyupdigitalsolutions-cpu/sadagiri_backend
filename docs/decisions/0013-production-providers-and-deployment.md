# ADR 0013: Production providers and deployment

Status: accepted · 2026-12-24

Production must work by setting environment variables only, with development unchanged. Each provider sits
behind its existing interface and is chosen by env; `NODE_ENV=production` refuses the development ones
(local storage, console SMS, console push). The operational side (every variable, first-deploy order,
backups, secret rotation, checklist) is in `docs/deploy.md`.

## Storage: S3-compatible driver (`infra/storage/s3-storage.ts`)

- `STORAGE_DRIVER=s3` with `S3_ENDPOINT/REGION/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY` (AWS SDK v3). Works with
  Supabase Storage's S3 endpoint (path-style, `S3_FORCE_PATH_STYLE=true` by default).
- **Server-side upload** into a **private bucket**: the API keeps doing the type, size, dimension and content
  checks and the image clean-up before anything is stored; clients never get write URLs. Objects carry no ACL.
- **Presigned GET URLs** for downloads with `ResponseContentType` and `ResponseContentDisposition` (images
  inline, everything else attachment, the same rule as the local driver's `/api/files/:token`). The signing
  time is floored to the minute and the expiry extended by the elapsed seconds, so a URL is stable for a minute
  (browser and React Query caches hit) and still valid for at least `FILE_URL_TTL_SECONDS`.
- To verify on staging: that Supabase honours the `response-content-*` overrides on presigned GETs.

## Photos: EXIF removal, rotation, thumbnails (`infra/images/process-image.ts`, sharp)

- Every image upload is decoded and re-encoded: `.rotate()` applies the EXIF orientation to the pixels, and
  re-encoding without `withMetadata` drops EXIF (GPS, device, timestamps), XMP and IPTC. Patients' homes must not
  leak through photo metadata. The stored bytes are what gets hashed and measured.
- Originals are not resized (clinical detail); `limitInputPixels` 60 MP guards against decompression bombs, and
  an image that can't be decoded is rejected with `upload.type`.
- Care-update photos also get a 320 px JPEG thumbnail (`uploads.thumbnail_key`, which already existed). The
  contract gains `CareUpdate.photos[].thumbnailUrl?` (optional, additive); the local driver's token carries
  `v: 't'` for the thumbnail variant.

## Upload cleanup (`modules/uploads/upload-cleanup.ts`)

Hourly job `uploads.cleanup` (BullMQ with Redis, in-process otherwise, deduplicated per hour by job id). It
deletes uploads still unattached 24 h after creation (the claim window), **row first** with a compare-and-set
(still unattached, no record pointing at it), then the object and thumbnail. A sweep racing a claim, or two
API instances sweeping at once, therefore can't delete a file in use; an object left behind by a storage error
is unreachable (no row, no signed URL).

## Push: FCM HTTP v1 (`infra/push/fcm.ts`)

- No Firebase Admin SDK: an OAuth 2 JWT-bearer assertion signed with `jose` (already a dependency) from the
  service account in `FCM_SERVICE_ACCOUNT_JSON` (raw or base64), access token cached until a minute before
  expiry and refreshed once on 401. One request per token (v1 has no multicast).
- Dead tokens (`UNREGISTERED`, `SENDER_ID_MISMATCH`, an invalid registration token) are returned and deleted;
  429/5xx/network errors are retried with backoff (`Retry-After` honoured); payload errors are logged and the
  token kept. Tokens are logged by their last six characters only.
- **Android channels are part of the contract** (`packages/contracts/src/push.ts`): the apps type their channel
  lists against `StaffPushChannel` / `FamilyPushChannel`, and `pushChannel(role, type)` picks the channel per
  notification. Emergencies, concerns and missed visits use care-mobile's `alerts` channel (max importance) with
  high priority. The env vars for channel names from the first draft were dropped: names that must match the
  apps belong in the shared contract, not in configuration.
- **iOS gap**: expo-notifications' `getDevicePushTokenAsync()` returns an APNs token on iOS, which FCM v1 can't
  address. The provider keeps and skips those tokens. Before an iOS release, either add
  `@react-native-firebase/messaging` to the apps or add an APNs provider (docs/deploy.md §4.3).
- `app.config.ts` in each Expo app passes `GOOGLE_SERVICES_JSON` (EAS file variable) to the build, so Android
  release builds register real FCM tokens; without it they build and simply have no push.

## SMS: MSG91 with retries (`infra/sms/sms.ts`)

- The API sends MSG91's template ids; the DLT template id and sender are attached to each template in the MSG91
  dashboard. We don't send `DLT_TE_ID` from the API: v5's OTP and Flow APIs take the MSG91 template id, and
  sending unverified extra parameters risks rejected messages.
- Retries inside the provider (`MSG91_MAX_ATTEMPTS`, backoff 1 s, 2 s, …) for network errors, timeouts, 429 and
  5xx; a 4xx or a body without `"type":"success"` fails at once.
- The `sms.send` job now runs **once** (`attempts: 1`) and is removed from Redis on completion **and** on
  failure: retries no longer multiply (3 job attempts × 3 provider attempts) and OTPs or temporary passwords
  never sit in BullMQ's failed list. The in-process runner now honours per-job `attempts` too. Logs carry the
  last four digits of the mobile and never the OTP or password (MSG91's error text is scrubbed of them).

## Deployment

- **Docker** (`apps/api/Dockerfile`, build context = repository root): `npm ci -w @fc/api` (no Expo/React
  Native install), `prisma generate`, esbuild; the runtime stage has production dependencies only and runs as
  `node` under `tini`. `prisma` and `dotenv` moved to `dependencies` because `migrate deploy` and
  `prisma.config.ts` need them at runtime.
- **Start sequence** (`scripts/docker-start.sh`): `prisma migrate deploy`, then `prisma db execute --file
  prisma/sql/roles.sql` (idempotent grants for new tables, which README requires after every deploy), then
  `exec node dist/server.js`. `RUN_MIGRATIONS=false` skips both for platforms with a release phase.
- **/health**: 200 only when `SELECT 1` answers within 3 s; 503 while draining. A shared `common/lifecycle.ts`
  flag is set first thing on SIGTERM, so load balancers stop routing before the server closes. Shutdown was
  reviewed and reordered: timers → stop accepting + close idle keep-alives → Socket.IO → wait for in-flight
  requests → job worker → Redis → database, bounded by `SHUTDOWN_TIMEOUT_SECONDS` (was a fixed 10 s, shorter
  than a typical stop timeout).
- **Production seed** (`prisma/seed/seed-prod.ts`, bundled to `dist/seed-prod.js`): the first super admin from
  `PROD_SUPER_ADMIN_*` plus the default settings rows; never resets an existing user; refuses weak, example and
  development passwords and a mobile owned by a non-admin. The contract has no "must change password" flag
  (no field on `User`, no login step), so a forced change isn't possible without a contract change. Documented
  as a manual step instead of inventing an endpoint. Settings defaults moved to `settings.defaults.ts` so the
  seed doesn't load the app's env or database client.
- **Cloudflare Pages** (`scripts/vite-cloudflare-pages.ts`, a Vite plugin in both web apps): `_redirects` for
  client-side routes; `_headers` with a CSP generated from the build's `VITE_API_BASE_URL`, `VITE_SOCKET_URL`
  and the new build-only `VITE_FILES_ORIGINS`, so staging and production each allow exactly their own origins.
  `script-src 'self'` (the build has no inline scripts); `style-src` allows inline styles because sonner injects
  a `<style>` element. The mock service worker is removed from non-mock builds.
- **EAS**: development / preview / production profiles with `EXPO_PUBLIC_*` per profile, remote app versioning
  with auto-increment on production builds, a channel per profile for EAS Update. `expo-notifications`'
  `defaultChannel` now names a channel the apps actually create.

## Quick fixes from the live sweep

- Family CSV export: task categories as English labels (`common.json` categories) instead of raw keys.
- Care-update submit and resubmit reject tasks outside the visit's applicable set (`tasksForVisit`), and
  duplicates, with `VALIDATION_ERROR` / `fieldErrors.tasks = update.taskNotInVisit`. Resubmit also accepts the
  tasks already in the update's snapshot, so a plan edited after the first submission doesn't block a fix.
