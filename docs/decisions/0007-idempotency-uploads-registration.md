# 0007: Idempotency, uploads, self-registration, app config, /users/me

Status: accepted · 2026-12-23

## Context

Second backend slice after auth (ADR 0006): everything a new person needs to request access (upload ID → register → wait → sign in), the profile endpoints, and the Idempotency-Key behaviour every later command endpoint relies on.

## Decisions

**Idempotency is applied by `ContractRouter`** from the registry's `idempotent` flag, after authentication, so it cannot be forgotten on a new endpoint. The response is captured from `res.json` and stored in `idempotency_keys` when the response finishes. A short in-flight lock in the KV store (Redis or memory) turns a concurrent duplicate into 409 `CONFLICT` (`details.inProgress`) instead of a second execution; the lock is released only after the row is written. The request fingerprint is an HMAC (HASH_SECRET) of method, URL, caller and the canonical JSON body, because bodies can contain passwords. A missing header is allowed (the apps always send one). Stored: 2xx and deterministic 4xx; not stored: 401/403/408/429/5xx. Expired rows are ignored and replaced; a cleanup job comes with the jobs module.

**Uploads.** `multer` memory storage, one file, stops reading past 10 MB. Type from magic bytes only (JPEG `FF D8 FF`, PNG signature, `%PDF-`); dimensions read from PNG IHDR / JPEG SOF headers (no image library). Per-context rules live in `upload-rules.ts` (types, size, min 200 px for profile photos, max 10 000 px, roles). Admins may upload every context (they fill in forms for others). Random storage key `<context>/<yyyy>/<mm>/<uuid>.<ext>`; the sanitised original name is metadata only. If the DB insert fails, the stored file is removed.

There is no malware scanner yet. As a stop-gap, PDFs containing `/JavaScript`, `/JS`, `/Launch`, `/EmbeddedFile(s)`, `/RichMedia` or `/XFA` are refused. This is a heuristic (compressed object streams can hide tokens), not a replacement for scanning: the spec's quarantine + scan step is still open.

**Storage behind `FileStorage`** (`put`, `read`, `remove`, `signedUrl`). Development uses `LocalDiskStorage` under `apps/api/storage` (gitignored); production refuses `STORAGE_DRIVER=local`, so the S3-compatible driver must exist before deploying. Local signed URLs are `GET /api/files/<token>` (outside `/api/v1`, so not part of the app contract): token = base64url payload `{ upload id, disposition, expiry }` + HMAC (`FILE_URL_SECRET`). The token names the upload id, never the storage key, and the route looks the row up (a deleted upload stops being served). Expiry is rounded up to the next minute so the same image keeps the same URL for up to a minute (cacheable). Responses: `nosniff`, `Content-Disposition` (images inline, PDFs always attachment), `Cache-Control: private`, `Cross-Origin-Resource-Policy: cross-origin` (the web apps run on another origin in development), a sandboxing CSP. Tokens are redacted from request logs. `SessionUser.avatarUrl` and `StaffProfile.photoUrl` are now signed URLs.

**Claiming uploads.** A form that references a `fileId` claims it inside its transaction: right owner (`NULL` = anonymous registration upload), right context, not attached, under 24 h old; then `attached_at` and the owner are set with a compare-and-set update (a concurrent second claim → `CONFLICT`).

**Self-registration.** Pre-checks give the specific errors with the form's field names (`DUPLICATE_MOBILE`, `DUPLICATE_EMAIL`, `DUPLICATE_ID`, `DUPLICATE_REGISTRATION`, `PATIENT_LINKED`); if a concurrent request wins the race, the unique index fires and the pre-checks are re-run to explain it. Government ID numbers are stored as AES-256-GCM ciphertext (`GOV_ID_ENCRYPTION_KEY`), last 4 digits, and an HMAC for duplicate detection; the number is never returned. Family requests create a `pending_approval` user plus a `pending` family link (the partial unique index keeps one pending/active link per patient). Each self-registration is audited with the new user as actor. Registrations are limited to 5 per hour per IP; availability checks and the status lookup to 30 per minute per IP.

`GET /auth/check-registration` checks the **doctor registration number**: that is what the care app sends (`?number=<registration no.>`), so the registry's summary was corrected (it said "mobile").

`GET /patients/search` (public, minimal fields, active patients, ≤ 5 results, 20/min per IP) ships now although it belongs to the patients module: the family request-access form cannot work without it.

**Settings and app config.** Defaults in code; the seed creates the `system` and `app` rows only if missing (values changed later survive re-seeding). `AppConfig.checkIn.radiusMeters` comes from `system.checkInRadiusMeters`, the single source that visit check-in will also use. Settings are cached 30 s per process. `X-App-Version` below `minVersion` → 426 `APP_UPDATE_REQUIRED` (except `GET /app/config`; never blocks when settings cannot be read; web sends no header).

**/users/me.** Family without an active link → `ACCESS_REVOKED`. Staff stats: completed visits this IST month, approved care updates, current assignments. One open profile-change request per user: a new one closes the previous as rejected ("Superseded"). Notification preferences are stored as JSON and always read back merged over the role's defaults (unknown keys dropped); PUT requires the complete object of the caller's kind. Device tokens upsert by token (a token moves to the new user); DELETE only touches the caller's own rows.

## Open items

- Malware scanning / quarantine, EXIF stripping, thumbnails, upload cleanup job, S3 driver.
- The care app uploads the staff **profile photo before sign-in** (`profile_photo` during registration), but the contract (and this slice) allow anonymous uploads only for `id_document` and `relationship_proof`. A staff registration with a photo therefore fails at the upload with 401. Needs a decision: allow anonymous `profile_photo` (contract change) or have the app upload the photo after approval.
- A rejected applicant keeps their mobile / ID number, so re-applying gives `DUPLICATE_*`; decide whether rejection frees them.
