# ADR 0012: Messaging, dashboards, reports, settings and audit logs (final slice)

Status: accepted · 2026-12-24

The last backend slice. With it every entry in `packages/contracts/src/endpoints.ts` is mounted (117), and
`test/routes.test.ts` fails on any registry entry without a route. This replaces ADR 0006's opt-in
`FC_REQUIRE_ALL_ENDPOINTS` flag, which no longer exists. Where the registry leaves a rule open, the
calling app's mock decided it; those choices are listed below.

## Alert assignees (fix A): one new endpoint

admin-web filled the alert assign picker from `/admin-users`, which is super_admin-only and lists admins
only. We added **`GET /alerts/:id/assignees`** (admin; `AlertAssignee[]`). It returns active admins and
super admins first, then active doctors, then nurses, who currently hold an assignment to the alert's
patient. `PUT /alerts/:id/assign` now accepts exactly that set (`assigneeWhere` in `alerts.service.ts`), so
the picker and the rule cannot drift. Caretakers are no longer assignable. admin-web's mock implements the
same rule. The registry has 117 entries: the specification's 116 plus this one.

## Messaging (`modules/conversations`)

- **Participants only.** Every conversation lookup includes `participants: { some: { userId } }`. A
  non-participant or a malformed id gets 404, never 403.
- **Who a family member can start with:** an active admin or super admin (the admin desk), or a caretaker,
  nurse or doctor with a current assignment to their linked patient. Anyone else → 404. The family-web mock
  returns **201 for a new conversation and 200 for an existing one**; the API does the same. A Postgres
  advisory lock on the user pair stops a double tap from creating two. The family apps only offer care team
  members; the admin desk is reachable by `participantId`.
- **Send.** The body has HTML stripped with the mock's rule (`/<[^>]*>/`, then stray `<` `>`), then trimmed.
  - Limits: at most 5000 characters after stripping (`message.tooLong`), not empty unless there are
    attachments (`message.empty`), at most 5 attachments (`message.attachments`).
  - Attachments are `message_attachment` uploads owned by the sender (`message.attachment` otherwise) and
    are claimed in the same transaction.
  - Rate limit: 30 messages a minute per user (spec), with Redis or memory → 429 `RATE_LIMITED`.
  - `Idempotency-Key` goes through the shared idempotency table (the `messages.idempotency_key` column
    stays unused).
  - The same transaction updates `last_message_*` and adds 1 to every other participant's `unread_count`.
    It also sets the sender's own `last_read_at` and resets their unread count to 0 (the mock lists the
    sender in `readBy`).
- **Live delivery.** `message:new` and `message:read` are emitted **in one call to the conversation room and
  every participant's user room**. Socket.IO de-duplicates sockets across rooms, so each socket gets the
  event once, and the first message of a new conversation reaches a socket that has not joined the room yet.
  On creation, both users' open sockets also join the room (`realtime/membership.ts`); on connect, a socket
  joins all its conversation rooms.
- **Notifications without spam.** A recipient gets a `new_message` notification only when their unread count
  in that conversation was 0 before this message, they are active, and their preferences allow it
  (`messages` for family and admins; staff always). So there is at most one per conversation while it stays
  unread. `PUT /conversations/:id/read` sets `last_read_at`, resets unread to 0, marks that conversation's
  `new_message` notifications read, and emits `message:read`.
- **Typing.** The gateway relays `user:typing` only if the sender is a participant (checked once per socket
  and conversation, then cached on the socket). The relay goes to the room, excluding the sender, and carries
  the participant's name. It never goes through the outbox (it is ephemeral).
- `GET /conversations/:id/messages`: newest first, paged (default 50). `readBy` is derived from
  participants' `last_read_at`.

## Family dashboard (approval gate)

`GET /family/dashboard` covers the linked patient only (another `patientId`, a malformed one or a removed
link → 404).
- `latestCareUpdate`: the latest care update passing `familyGate` (approved, active link), serialized by the
  family serializer, which itself refuses anything not approved.
- `activeAlerts`: open, assigned or in-progress **concern alerts whose care update passes the same gate**.
  Concerns from pending or rejected updates, and all emergencies, never reach a family. Alerts are otherwise
  admin and staff only.
- `nextVisit`: the next scheduled or in-progress visit whose start plus grace has not passed.
- `unreadMessages`: the sum of the member's unread counts. `latest` is their most recent unread conversation
  (sender = last sender's name), as the mock does.
- The dashboard contract has no prescription or record fields, so those stay on their own gated endpoints
  (ADR 0011).

## Admin dashboards (`modules/dashboard`)

All days are IST calendar days and IST weeks start on Monday. Results are cached for 60 s in the KV store
(Redis when configured, else in-process). The viewer's own `unreadMessages` is never cached.
- **stats**:
  - `totalPatients`: active patients.
  - `activeCaretakers`: active caretakers and nurses. Doctors are excluded, as in the mock.
  - `today*`: today's IST visits; scheduled excludes cancelled.
  - `openConcerns`: open, assigned or in-progress alerts.
  - `pendingApprovals`: care updates pending approval.
  - Extras: `newPatientsThisMonth` (IST month), `caretakersAwaitingApproval` (staff accounts pending),
    `oldestPendingApprovalMinutes`, `criticalConcerns`, `familiesAwaitingApproval`, `prescriptionsPending`.
  - `trends` (7 IST days, oldest first): cumulative totals for patients and the care team; per-day counts for
    approvals (updates submitted), alerts raised, visits completed and check-ins (`ongoing`).
- **visit-chart** (`days`, default 7, max 90): `{date, scheduled (not cancelled), completed}` per day.
- **approval-chart** (`weeks`, default 4, max 26): per week, the approved and rejected **decisions made that
  week** (from `approval_records`), and `pending` = updates submitted that week and still waiting.
- **task-completion**: tasks on today's care updates, all statuses (it measures care given, not review):
  done of listed, with done tasks per category, most first.
- **recent-activity** (`limit`, default 10, max 50): merged from care updates submitted, approval decisions,
  check-ins, check-outs, missed visits (`updated_at`), alerts (`concern_reported`), self-registrations
  (family / care team) and prescriptions. Sorted newest first. Rendered by admin-web from `type` via i18n.

## Reports (`modules/reports`)

- `GET /reports/:type` accepts both `patient_summary` and admin-web's `patient-summary` (its mock normalises
  hyphens too). An unknown type → 404. Without dates, the range is the last 30 IST days. Any range over 366
  days (inclusive), or with end before start → 400 `INVALID_DATE_RANGE`. Columns, summary keys and the weekly
  chart (`a` = completed, `b` = all visits) follow admin-web's mock per type, except:
  - `doctor_visits` lists doctor visit records (the mock reused prescriptions);
  - `patient_summary` counts **approved** care updates only;
  - `pending_approvals` is the current queue (dates don't apply).
- `GET /reports?type=patient_summary` (family): linked patient only (else 404) and dates required. Counts
  and records come from care updates passing `familyGate` and **approved** prescriptions only. Visits are
  past ones only, as the mock does.
- `GET /reports/export`:
  - **Access:** admin, any type; family, `patient_summary` for their own patient only (anything else → 404).
  - **Response:** `text/csv` with a UTF-8 BOM, CRLF line ends, every cell quoted, quotes doubled. A cell
    starting with `=` `+` `-` `@`, tab or CR gets a leading `'` so spreadsheets don't run it as a formula.
  - **Audit:** every export writes an audit row with **new enum values** (action `export`, resource `report`,
    migration `20261225090000_audit_export_report`). `resourceId` is the type; `changes` holds the filters.
  - Mounted before `/reports/:type`.

## Settings and audit logs (super_admin)

- `PUT /settings/system` takes the whole `SystemSettings` object (unknown keys are refused). Ranges follow
  admin-web's settings form: radius 50–1000 m, grace 10–120 min, reminder 15–240 min, SLA 1–48 h, session
  5–120 min. Out of range → `settings.range` per field. It upserts `settings.system` and writes an audit row
  with `{before, after}` of the changed fields only, then invalidates this process's settings cache (other
  processes refresh within 30 s). `GET /app/config` already takes `checkIn.radiusMeters` from
  `system.checkInRadiusMeters`, so there is one source of truth.
- `GET /audit-logs`: newest first, paged (default 20). Search matches the actor's name, the record label, or
  an action or resource name. Read-only: no write route exists, and the `fc_app` role cannot update or
  delete rows. `changes` is not part of the `AuditLog` contract and is never selected. Beyond that,
  `writeAudit` now passes every `changes` value through `redactSecrets`, which replaces any password,
  passcode, secret, token, OTP, hash, API key, authorization, cookie, PIN or ID-number key at any depth. The
  existing callers were checked and stored none.

## Live sweep follow-ups (24 Dec 2026)

Run against the compiled API (`npm run build`, `npm run start:prod`), the Vite production builds via `vite preview`,
and the Expo apps on web with `EXPO_PUBLIC_USE_MOCKS=false`. Fixes from it:

- `Prescription` (shared admin + family type) gained `medicationDetails?`, the doctor's free text. admin-web's
  review sheet, family-web and family-mobile show it; the family view is still approved-only.
- Local storage root: resolved from the `@fc/api` package.json instead of a path relative to the source file,
  which pointed outside `apps/api` from `dist/`.
- `POST /conversations` serialises creation with `pg_advisory_xact_lock` through `$executeRaw`; `$queryRaw` cannot
  deserialise the function's `void` result.
- Family report: a visit completed before its scheduled start (check-in opens 30 min early) counts as a past visit.
- care-mobile Alerts: the style map is keyed by every `NotificationCategory`; `account` notifications crashed the list.

Noted, not changed: the server accepts care-update tasks outside the visit's applicable set (for example a `daily`
task on a later visit). The apps only send the visit's own tasks.

