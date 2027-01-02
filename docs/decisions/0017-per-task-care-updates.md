# ADR 0017: Sending one care plan task at a time

Status: accepted · 2027-01-02

A caretaker or nurse can send a single ticked task to admin while the visit is still running, with an optional
photo and a one-line note. Admin approves or rejects that one task, and the family sees an approved task straight
away. The final visit report (vitals, food, mobility, notes, concern) stays, and it is still the only thing that
ends the visit.

## Decision: one table, a `kind` column

A task update is a `care_updates` row with `kind = 'task'`; the visit report is `kind = 'visit'` (the default, so
every existing row is a visit report). Reusing the table keeps, without new code paths:

- the approval gate: family queries use `status = 'approved'` and `toFamilyCareUpdate` refuses anything else, so a
  pending or rejected task, and its photo, never reach a family;
- approve / reject with role, state and `version` checks, `approval_records`, the audit log and history;
- photo claiming and signing (`care_update_photos`, `uploads`), the outbox and the realtime rooms.

New columns: `kind`, `plan_task_id` (which plan task), `completed_at` (when the task was done; a task has no
check-in or check-out of its own) and `withdrawn_at`. A task update carries one `care_update_tasks` row
(`done = true`) and puts its note in `notes` (which is NOT NULL, so an empty note is `''`).

Checks in the database:

- `care_updates_one_per_visit` now covers `kind = 'visit'` only (one live visit report per visit, as before);
- `care_updates_one_per_task`: one task update per (visit, plan task), whatever its status; a rejected one is fixed
  and sent again through `PUT`, never sent twice;
- `care_updates_kind_shape`: a visit report has no `plan_task_id` and no `withdrawn_at`; a task update has both a
  `plan_task_id` and a `visit_id`;
- `care_updates_withdrawn_rejected`: only a rejected task can be withdrawn.

The migration (`20270102150000_care_update_tasks`) only adds a type, nullable columns, a column with a default,
checks every existing row already meets, and swaps one partial index for a narrower one. The old API keeps working
while it runs and afterwards (it never writes `kind`, so it writes visit reports). Tested on PGlite with rows from
before the change (`test/migration-care-update-tasks.test.ts`).

## Endpoints

- `POST /care-updates/task` (staff, idempotent): `{ visitId, taskId, photoIds (0–3), note?, completedAt,
  clientUpdatedAt }`. Own visit only (else 404). The visit must be `in_progress` or `completed` (late sending after
  the final report is allowed); `scheduled` → `409 CONFLICT`, cancelled or missed → `409 VISIT_CLOSED`.
  `completedAt` must lie between check-in − 5 min and now + 5 min. A second send for the same task →
  `409 CONFLICT` with `details.careUpdateId` and `status`. **The visit is not changed**: no check-out, no status.
- `PUT /care-updates/:id/task` (idempotent): fix and send again a rejected task; kept photos + new photos ≤ 3;
  `baseVersion` checked; clears a withdrawal.
- `POST /care-updates/:id/withdraw`: "I did not do this task" for a rejected task; it leaves "needs changes" lists
  and counts. No events.
- `GET /care-updates` and `/care-updates/mine` take `kind=visit|task|all`.
- `GET /visits/:id` (staff) returns `taskUpdates` so the app can merge the server's state into its draft.
- `PUT /care-updates/:id` (visit report resubmit) refuses a task update (`409 CONFLICT`). When the final report is
  sent (`POST /care-updates` or its resubmit), every task already sent and waiting or approved counts as done, even
  if the draft says otherwise.

## Who counts what

- Reports, vitals, profile statistics, the family visit list and the care-team report read visit reports only, so a
  task is never counted twice.
- The dashboard's task completion counts a task update only while its visit has no live visit report.
- "Pending approvals" counts both kinds: each one is a decision admin has to make.
- The admin detail of a visit report lists the tasks of that visit already sent on their own (`sentTasks`).

## Notifications and realtime

Events carry `kind`. Admin: "<caretaker> completed a task for <patient>", the task name in the body, link to the
approval. Family, after approval only: "New care update for <patient>", no task name. Caretaker: a push on
rejection; an approved task updates the screen through the socket without a push.

## Differences from the request, and why

- Per-task sending is offered while filling in a new visit. While correcting a **rejected visit report**, ticks
  stay plain checkboxes, because that screen re-sends the whole report.
- "I did not do this task" needs a connection (it is not queued): it must reach admin before the tick is removed.
- A rejected task that is not withdrawn keeps its tick locked until it is fixed or withdrawn, so the final report
  cannot silently contradict it.
- During a rolling deploy, an old API instance could briefly treat a task update as the visit's live report
  (its query has no `kind` filter). The window is short and only affects that instance's duplicate check.
