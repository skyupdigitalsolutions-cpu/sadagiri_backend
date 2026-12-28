# Where the code differs from the specification text

The specification (v1.1 PDF / .txt) contradicts itself in a few places, and some of its lists predate the screens. The rule: **`packages/contracts` wins**. The frontends, mocks, Prisma schema and endpoint registry all follow it, and `npm run check:contract` keeps them in step. This page lists every place where that differs from the spec's wording, so nobody "fixes" the code back to the spec.

| Topic | Spec says | Code uses | Why |
|---|---|---|---|
| Family role name | `patient_family` | `family` | Shorter, used by every screen and route guard |
| Account statuses | `pending_approval, active, deactivated, rejected, suspended` | `pending_approval, active, deactivated, rejected, locked` | "Suspended" behaves exactly like deactivated, so it is deactivated. `locked` is the 30-minute lock after 10 consecutive wrong passwords |
| Patient statuses | `active, inactive` | adds `discharged` | The admin patient list filters on it |
| Relationship | `parent, spouse, child, sibling, other` (and `son` / `Son` in examples) | `son, daughter, spouse, sibling, grandchild, parent, relative, guardian, other` | The registration screens ask for these; "child" is ambiguous for elderly care |
| Task categories | `personal_care, food_nutrition, mobility_exercise, medication_support, vitals_observations` | `personal_care, food_nutrition, mobility, medication, vitals` | One name per category across screens, filters and the database |
| Prescription status | `pending_approval, approved, rejected` | `pending, approved, rejected` | Matches the doctor and admin screens |
| Care update `draft` | a stored status | kept on the phone only (offline queue); the database starts at `pending_approval` | A draft never reaches the server |
| Notification types | `care_update, prescription, visit, message, alert, approval` | 23 specific types (`NOTIFICATION_TYPES`) grouped into 5 categories (`NOTIFICATION_CATEGORY`); the list filter is `?category=` | Each type has its own icon, text and link; categories drive the tabs |
| Error body | flat `{ success, code, message, fieldErrors }` in examples | nested `{ success: false, error: { code, message, fieldErrors, details, requestId } }`; clients accept both | Room for `details` and `requestId` |
| Field error values | free text in examples | keys only: validation keys or `ERROR_CODES` | The apps are in six languages |
| Uploads | URLs inside forms | `POST /uploads` (multipart `file` + `context`) returns `fileId`; forms send `fileId`s | Files are private; links are signed per request |
| Device tokens | `users.fcmTokens[]` array | `device_tokens` table, same endpoints (`POST /users/me/fcm-token`, `DELETE /users/me/fcm-token/:token`) | One row per device with platform and app version |
| Refresh tokens | one hash per user | `sessions` table: one row per device, rotated on each refresh | Sign-out of one device; reuse detection |
| Messages order | not specified | page 1 = newest messages | Chat screens load the latest first and page backwards |
| Family report vs admin reports | one `/reports` family of routes | admin `GET /reports/:type`, family `GET /reports?type=patient_summary` | Different shapes and access rules |
| IDs | `_id` (MongoDB era) | `_id` in every API object, UUID in PostgreSQL | The frontends were built on `_id`; the serializer maps `id → _id` |
