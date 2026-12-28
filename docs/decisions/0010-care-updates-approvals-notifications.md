# 0010: Care updates, the approval centre, notifications and /staff/home

Status: accepted · 2026-12-24

## Context

Fifth backend slice: the 10 `/care-updates` endpoints (submit, resubmit, list, detail, approve, reject, history, counts, mine, mine/counts), concern alerts created from care updates, the 4 `/notifications` endpoints, push delivery, and `GET /staff/home`. This is the approval gate: a mistake here shows unreviewed medical information to a family. Where `packages/contracts` leaves a rule open we follow the mock of the app that uses the endpoint; such rules are marked *(mock)*. The one place we deliberately depart from a mock is marked **(not the mock)**.

## The approval gate

Families only ever see **approved** care updates for a patient they follow through an **active** family link. The gate is applied in layers, so one mistake doesn't leak anything:

1. **Queries.** Every family read ANDs `familyGate(userId)` = `{ status: 'approved', patient: { familyLinks: { some: { familyUserId, status: 'active' } } } }` with the caller's filters, so no filter can widen it. `status` from a family is ignored. A `patientId` that isn't their linked patient → 404, like the other family reads.
2. **Serializer.** `toFamilyCareUpdate` throws `NOT_FOUND` for anything not approved. The family list also drops such a row before serializing. The family view has no `review`, reason, category, `unreviewed`, `withinRadius`, `nutrition`/`mobility` drafts or `taskIds`. History is admin-only (403 for family).
3. **Photo URLs** are signed in the serializer. The family path only reaches it for approved rows, so a pending or rejected update's photo is never signed for a family. `approval-gate.test.ts` records every signing call.
4. **Realtime.** `care-update:submitted` goes to `role:admin` only. `care-update:rejected` goes to `role:admin` and the caretaker's user room. `care-update:approved` is the only care-update event that reaches `patient:<id>:family`, and only from the approve command. `alert:new` for a concern goes to `role:admin` and `patient:<id>:staff`, never the family room (the update isn't approved yet).
5. **Notifications.** Families get only `care_update_approved` ("New care update available for [Patient Name]", spec §notifications), and only if their `careUpdates` preference is on. The rejection notification (with the reason) goes to the caretaker only.

`approval-gate.test.ts` serves care-update queries from an in-memory table **using the real `where` the code sends** (a small Prisma-filter evaluator that throws on unknown filter shapes). It covers list (every `status` value, no `patientId`, another family's patient, a removed link), detail (pending, rejected, another family's approved, approved), photo signing, the rooms of every event from submit, reject and approve, family notifications and preferences, and a list query that returns too much. Removing `status: 'approved'` from the gate fails it (checked by mutation).

## Status commands

The status changes only through submit (→ pending), approve, reject and resubmit (rejected → pending). Each runs in **one transaction**:

- `SELECT id FROM care_updates WHERE id = $1 FOR UPDATE`, then the row is read again (the current-state check). Not `pending_approval` → `409 ALREADY_PROCESSED` for approve/reject; not `rejected` → `ALREADY_PROCESSED` for resubmit. Approving twice, approving after a reject and resubmitting a pending update are all `ALREADY_PROCESSED`.
- `UPDATE … WHERE id AND status AND version = <locked version>`. Zero rows → `ALREADY_PROCESSED` and the transaction rolls back.
- An `approval_records` row (`subject_type care_update`, decision, reason, category, the **version decided**), an audit row (`approve` / `reject` / `create` / `update` with `resubmitted: true`) and the outbox events.

**Reject requires a category and a reason of 10–1000 characters.** `RejectRequest` is now `{ reason: string; category: RejectionCategory }` (it was all-optional). `rejectUpdateSchema` in `packages/validation` requires both, with the new key `reject.category`. admin-web's dialog no longer says "(optional)", validates both and always sends both; its mock validates too. The DB CHECK `care_updates_rejection_reason` was already the backstop.

**History** is built from audit rows (`create` → submitted v1, `update` with `resubmitted` → resubmitted vN) and `approval_records` (decisions with their version and reason), in time order. This matches admin-web's mock (`historyFor`).

## Submission (`POST /care-updates`)

- **Own visit only** (404 otherwise). The visit must be **in progress or completed**. A scheduled visit → `409 CONFLICT` ("check in first"); cancelled or missed → `VISIT_CLOSED`.
- **Submitting on an in-progress visit completes it** at `checkOutAt` *(mock: care-mobile never calls check-out itself; its review screen sends `checkOutAt: now`)*. This emits `visit:status-changed` and the family's "visit complete" notice, and writes a visit `status_change` audit row (`via: care_update`). A check-out in the future (beyond 5 min of clock skew) or before the check-in → `{ checkOutAt: 'visit.checkInTime' }`.
- **One live update per visit**: a pending or approved one → `409 VISIT_CLOSED` *(mock)*. Submissions for one visit are serialised with `SELECT … FROM visits … FOR UPDATE`. The partial unique index `care_updates_one_per_visit` is the backstop (P2002 → `VISIT_CLOSED`). A visit whose only update was rejected can take a new POST *(mock)*; the normal path is resubmit.
- **Task snapshot**: when `taskId` is one of the patient's plan tasks, title and category are copied from the plan (`care_plan_task_id` set). Otherwise the phone's values are kept with `care_plan_task_id` NULL.
- **Form rules** are the shared ones: `checkCareUpdate` (at least one task done, notes, ≤ 5 photos, concern text) and `checkVitals` (ranges; nurses must record the core vitals). Field errors are keyed `tasks`, `notes`, `photoIds`, `concern`, `vitals.<field>`. On top, the **column rules**: pulse, BP, SpO₂ and blood sugar must be whole numbers (SMALLINT), weight ≥ 1 kg (the DB CHECK starts at 1, the shared range at 0.5), temperature and weight rounded to one decimal. The DB CHECKs stay as the backstop.
- **Photos** are upload ids with context `care_update_photo`, **uploaded by the caller**, not attached yet and less than 24 h old (`uploadClaims`). Anything else, including another user's upload or the same id twice → `{ photoIds: 'update.photoMissing' }` (new key). They are marked attached in the same transaction. An offline replay later than 24 h after the photo upload needs the photo uploaded again.
- **Offline replays**: the endpoint is idempotent (`Idempotency-Key` replays the first response), and `clientUpdatedAt` is stored for the resubmit conflict check.

### Concerns become alerts at once

A concern creates a `care_update_concerns` row **and an open alert** straight away, without waiting for approval: admins and the care team must see it now. The reference is `CN-YYMM-####` (IST month, number from the shared `alert_reference_seq`, so it never collides with `EM-…`). The title is "Concern: <first line>". An `alert_events` row (`reported`) is written, and `alert:new` goes to `role:admin` + the patient's staff room. **Critical** concerns also notify the patient's current doctor (`concern_raised`, link `alerts`). On resubmit, an alert is raised only if the concern is new or changed (severity or text), so fixing a typo elsewhere doesn't raise a duplicate.

## Resubmit (`PUT /care-updates/:id`)

Own update only (404). `ALREADY_PROCESSED` unless rejected. `VERSION_CONFLICT` if `baseVersion` ≠ the current version, **or if `clientUpdatedAt` is before the rejection** (`reviewed_at`): a draft last changed before the admin's feedback can't be a response to it. Tasks, vitals, nutrition, mobility, notes and the concern are replaced. The review fields are cleared (kept in `approval_records`). `version + 1`, `submitted_at = now`, back to `pending_approval`, `care-update:submitted` to admins.

**Photos from the first submission stay attached and `photoIds` adds new ones (not the mock).** care-mobile's mock replaces the photos with `photoIds`. But the app tells the caretaker "Photos from the first submission stay attached. Add new ones if admin asked for them.", and its reopened draft never resends the earlier ids (`photos: []`). Following the mock would silently delete every photo on each resubmit. The total stays ≤ 5 (`update.photos`). Found during the end-to-end run.

## Reads

- **List** (admin, family): `status` (admin only), `patientId`, `startDate`/`endDate` on the visit date, `category` = updates with a **done** task in those categories *(family-web mock)*, `sort` on `submittedAt`/`createdAt`/`visitDate` (default `submittedAt:desc`; the approval queue asks for `submittedAt:asc`).
- **Detail**: admin gets `CareUpdateDetail` = the update + `previous`, up to 3 other approved updates of the patient, newest first *(admin-web mock)*. `CareUpdateDetail` is now in `packages/contracts` (admin-web had it locally). Staff get their own `StaffCareUpdate` (with the review, nutrition, mobility and `taskIds` index-aligned with `tasks` for "Correct & resubmit"). Family get the approved `CareUpdate`.
- `unreviewed` = `status === 'pending_approval'` (admin-web shows it as the unread dot). `withinRadius` is admin/staff only.
- **Counts** and **mine/counts** return `{ all, pending_approval, approved, rejected }`. **Mine** is the caller's own updates, newest first.

## Notifications

`GET /notifications` covers only the caller's rows. `category` filters by `NOTIFICATION_CATEGORY[type]`; `read=true|false`; newest first unless `sort=createdAt:asc`. Other endpoints:

- `unread-count`.
- `PUT /:id/read`: own only. Someone else's or an unknown id → 404; marking a read one again is fine.
- `mark-all-read`.

Notification texts follow the spec table: "Your care update for [Patient] has been approved", "…needs changes — tap to view feedback" (body = the reason), "New care update from [Caretaker] for [Patient]" (admins with `newSubmissions` on), "New care update available for [Patient Name]". Links per app:

| Recipient | Link |
|---|---|
| admin | `/approvals?id=` |
| care-mobile | `submission/<id>` |
| family | `/care-timeline?update=<id>` (family-web focuses the update; family-mobile opens the Care tab) |

## Push

`infra/push/push.ts` mirrors SMS: a `PushProvider` interface, a **console** provider in development (`[DEV PUSH] …` in the API log; `PUSH_PROVIDER=console`, refused in production until FCM is added), and `setPushProvider` for tests and FCM. When the outbox publisher emits `notification:new`, it queues `push.send { notificationId }`. The job is therefore only queued after the notification's transaction has committed. The job loads the notification and sends to the recipient's `device_tokens`. It skips read notifications, inactive accounts, users without devices, and types the recipient's preferences turn off:

- **family**: `careUpdates`, `visitReminders`, `prescriptions`, `messages`.
- **admin**: `newSubmissions`, `criticalAlerts`, `missedVisits`, `registrations`, `prescriptions`, `messages`.
- **care team**: always (no preferences in the contract).

Tokens the provider rejects are deleted.

## /staff/home

As care-mobile's mock builds it:

- today's own visits by start time;
- `stats` = completed / in progress (`pending`) / scheduled (`upcoming`) today;
- `currentVisit` = the visit in progress (with task progress);
- `needsChanges` = own rejected updates (`visitDate` = visit start, `reason`), newest rejection first, up to 20;
- `unread.messages` = sum of `conversation_participants.unread_count` (0 until messaging is built);
- `unread.notifications` = the unread count.

## Dev fixes in this slice

- The development CORS default and `.env.example` include the Expo web origins `http://localhost:8081` and `http://localhost:19006`.
- care-mobile and family-mobile: with `EXPO_PUBLIC_SOCKET_URL` empty and `EXPO_PUBLIC_API_BASE_URL` set, the socket connects to the API's origin (the base URL without its path), not the page origin (Metro). admin-web and family-web do the same with an absolute `VITE_API_BASE_URL`; with the default relative `/api/v1`, they keep the page origin (the Vite proxy).

## Consequences

- 82 of 115 endpoints are implemented.
- Concern alerts exist before the alerts endpoints do; `/alerts` (list, get, assign, status) is the next slice that reads them.
- FCM is a new `PushProvider`; nothing else changes.
