# 0009: Care plans and visits

Status: accepted · 2026-12-24

## Context

Fourth backend slice: care plans (list, create, get, update, clone) and visits (list, create, get, cancel, check-in, check-out, calendar, check-overlap, live), the visit reminder and missed-visit jobs, and the visit realtime events. Where `packages/contracts` leaves a rule open we follow the mock of the app that uses the endpoint (the UI was built on it); each such rule is marked *(mock)* below.

## Decisions

### Care plans

**Create** makes an **active** plan *(admin-web mock)*. The start date may not be before today in IST (`plan.startPast`; the shared Zod schema uses the server's local date, so the service repeats the check in IST). An unknown patient → 400 `{ patientId: 'patient.required' }` *(mock)*.

**Names are unique per patient, ignoring case** *(mock)*: 409 `DUPLICATE_NAME` with `{ name: 'carePlan.duplicateName' }`. The pre-check is backed by a unique index on `(patient_id, lower(name))`, so two admins racing get the same error.

**Several plans per patient** are allowed. `hasActivePlan` (patient list and lookup) and `hasCarePlan=without` show who has no active plan; the create form's picker uses them.

**Update replaces the whole task list.** The old `care_plan_tasks` rows are deleted and the new list inserted with `sort_order` = position. `care_update_tasks` keep their own copy of title and category, and their `care_plan_task_id` becomes NULL (`ON DELETE SET NULL`), so submitted updates never change. The patient of a plan can't change (clone instead); `status` is applied when sent *(mock: the detail page's "Mark completed" sends the plan back with `status: 'completed'`)*. The audit action is `status_change` when the status changed, otherwise `update`.

**Clone** copies description, dates, doctor instructions and tasks to `targetPatientId` under the given name as a **draft** *(mock)*, with `cloned_from_id` set. Unknown source or target → 404.

Task titles are up to 500 characters (the shared schema allows 500; the columns were 200, migration `20261224120000_care_plans_visits`).

### Scheduling (`POST /visits`)

**Times** arrive as IST `date` + `HH:mm`; we store `date` (DATE) and `start_time`/`end_time` (TIME) and return ISO instants. A visit may be entered up to 24 h after its start (`visit.past`, matching the shared schema's intent).

**Recurring** (`daily` / `weekdays` = Mon–Fri / `weekly` = same weekday, until a date, at most 90 days → `visit.untilMax`). The first date is always included even on a weekend *(mock)*. All rows are created by one `createManyAndReturn` in one transaction, sharing a `recurrence_id`.

**Overlap is all-or-nothing.** Before writing we look for the staff member's `scheduled`/`in_progress` visits on any of the dates that overlap the time range. Any clash → 409 `VISIT_OVERLAP` and nothing is created, with `details: { dates: [...], visit: { _id, patient, start, end } }` (the first clash, shaped like `VisitConflict`). If two requests race, the `visits_no_caretaker_overlap` exclusion constraint rejects the loser's whole insert; that error (SQLSTATE 23P01, detected through the error chain) is turned into the same `VISIT_OVERLAP`. The admin-web mock returns its overlap error outside the envelope; we use the standard envelope, and the UI already treats `VISIT_OVERLAP` by code.

**The staff member must be able to work.** Not active, or `on_leave_until` on or after any of the dates → 400 `{ caretakerId: 'visit.caretakerUnavailable' }` with `details.reason` (`inactive` | `on_leave`) and the dates. The patient must be active (otherwise 404 `{ patientId: 'family.patient' }`).

**Scheduling is how staff get assigned.** In the same transaction we insert a current `patient_assignments` row (role = the staff member's designation, else their role; `assigned_by` = the admin) with `ON CONFLICT DO NOTHING` on the one-current-assignment index. A new assignment emits `care-team:changed` to the patient's family room.

**One request, one announcement.** A series sends one `visit:scheduled` (for the first visit) and one notification each to the staff member (`New visit scheduled: [Patient] on [Date] at [Time]`, body summarising the series) and to each linked family member (`New visit scheduled for [Patient] on [Date]`), not one per row. The audit row is written once for the first visit, with the count and the recurrence.

### Reading

- **Admin** `GET /visits`: `from`/`to` (dates or instants, read as IST dates; default a week either side of today; at most 93 days → `INVALID_DATE_RANGE`), `status` including the computed `delayed` *(mock)*, `caretakerId`, `search` on patient or staff name *(mock)*. `limit` up to 2000 *(admin-web asks for a whole month view at once)*. Internal notes are included.
- **Staff**: their own visits only. `today`; `week` = today + 6 days; `past` = before today, plus today's closed visits whose end has passed, latest first *(care-mobile mock)*. `progress` is only computed for in-progress visits.
- **Family**: their linked patient only (otherwise 404). `upcoming` = scheduled, in progress or cancelled whose end hasn't passed (a cancelled visit stays visible until its time) *(mock)*; `past` = everything else, latest first. `from`/`to` (family-mobile) take precedence over `scope`; `sort` overrides the order. Internal notes, check-in coordinates and distances are never selected. `careUpdateId` is the approved care update only.
- **`delayed`** = scheduled, no check-in, now > start + `missedVisitGraceMinutes` (system setting, default 30).
- **Live** (admin) = in progress, plus today's/yesterday's delayed visits *(mock)*.
- **Calendar** (family) = one entry per IST day of the month with the count and the distinct statuses *(mock)*.

**Visit detail tasks** come from the patient's plans that are `active` and cover the visit date. `every_visit` always; `daily` only on the patient's first visit of that day; `weekly` only on the first visit of the week (Monday–Sunday). Cancelled and missed visits don't count when deciding "first". `as_needed` tasks are always listed with `required: false`. `carePlan` is the most recently started plan; `assignedDoctor` is the patient's current doctor (null if none).

### Changing state

**Cancel** (admin): **scheduled visits only**, reason required (≤ 500, the column size). Completed, missed or cancelled → 409 `VISIT_CLOSED`; in progress → 409 `CONFLICT`. admin-web's "Cancel visit" button is now shown for scheduled visits only (it used to allow in-progress visits), and its reason box is limited to 500 characters (`ReasonDialog` gained a `maxLength` prop, default 1000).

**Check-in** (own visit): scheduled → in progress.
- The window, from 30 minutes before the start until the end, is judged by the request's `at`, not by the server clock: care-mobile's offline queue sends check-ins later with the original time. `at` more than 5 minutes in the future → `{ at: 'visit.checkInTime' }`. Too early → 409 `CONFLICT` with `details.opensAt`; after the end → `VISIT_CLOSED`.
- A visit the sweep already marked **missed** is still accepted when `at` falls inside the window (an offline check-in that arrived late). If the slot has since been given to another visit, the exclusion constraint answers `VISIT_OVERLAP`.
- Checking in again returns the first check-in unchanged *(mock)*. Completed check-ins also answer with the stored values; cancelled → `VISIT_CLOSED`. These all fit the offline queue, which treats `VISIT_CLOSED` and `CONFLICT` as conflicts.
- **GPS**: with `settings.app.checkIn.gpsEnabled` the distance to the patient's home is computed (haversine) and `withinRadius` = distance ≤ `radiusMeters`. Outside the radius is recorded, never blocked. GPS off, no location sent, or no home coordinates → `withinRadius`/`distanceMeters` null; with GPS off the location isn't stored either.

**Check-out**: in progress → completed (`at` must not be before the check-in). Before check-in → 409 `CONFLICT`; repeated → the first check-out; cancelled or missed → `VISIT_CLOSED`. The family is notified (`Today's visit with [Patient] is complete`).

Every transition is a compare-and-set on the status the service read (a lost race → `CONFLICT`), bumps `version`, writes the outbox event `visit:status-changed`, and writes an audit row. `AuditAction` has no cancel or check-in, so these use `status_change` with `{ status: { from, to } }` plus the reason, time and distance.

**Events** (`visit:scheduled`, `visit:cancelled`, `visit:status-changed`) go to the staff member's user room, the patient's family room and `role:admin`.

### Jobs

One **sweep every minute** instead of a delayed job per visit (no jobs to move or delete when a visit is cancelled, and it survives restarts). With Redis it is a BullMQ job with a per-minute `jobId`, so several API processes run it once; without Redis it runs in-process.
- **Reminder**: scheduled visits starting 45–60 minutes from now, once per visit (`visits.reminder_sent_at`, new column) → `Reminder: Visit with [Patient] in 1 hour` to the staff member.
- **Missed**: scheduled visits with no check-in whose start + `missedVisitGraceMinutes` has passed → `missed`, with the event and `Missed visit: [Patient] at [Time] — please update` to the staff member and to active admins whose `missedVisits` preference isn't off. Each visit is a compare-and-set, so a check-in that lands meanwhile wins. There is no audit row (no actor); the outbox event records it.

## Consequences

- 67 of 115 endpoints are implemented.
- The missed-visit grace and the GPS radius are read from the settings service on each request and each sweep, so an admin change applies to the next one.
- A late offline check-in can move a missed visit back to in progress; reports should count the final status.
- care-mobile's home screen and notifications list still need `/staff/home` and `/notifications` (later slices). In the end-to-end run the visits screens were reached by answering `/staff/home` with an empty stub in the browser.
