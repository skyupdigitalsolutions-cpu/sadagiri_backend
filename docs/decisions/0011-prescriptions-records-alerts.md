# 0011: Prescriptions, medical records, doctor visits, alerts and /doctor/home

Status: accepted · 2026-12-24

## Context

Sixth backend slice: the 7 `/prescriptions` endpoints (list, create, update, approve, reject, download, mine), `/medical-records` (list, download, and the new admin `POST`), `POST /doctor-visits`, the 5 `/alerts` endpoints (list, detail, assign, status, emergency) and `GET /doctor/home`. Where `packages/contracts` leaves a rule open we follow the mock of the app that uses the endpoint; those rules are marked *(mock)*.

## Contract changes

- **`POST /medical-records` (admin)**: body `MedicalRecordCreateRequest { patientId, title (2–200), type (MEDICAL_RECORD_TYPES), fileId }`. The upload context is `medical_record` and the response is `MedicalRecord`. The registry had left it out, but the spec lists it. admin-web has a new **Documents** tab on the patient page (list, signed download, upload dialog), backed by its mock.
- **`GET /medical-records` and `GET /medical-records/:id/download` are now admin + family.** Admin must pass `patientId` (missing or unknown → 404). The download was opened to admin as well so that the Documents tab can open files through the audited path.
- Audit enums gained `AuditAction.download` and `AuditResource.doctor_visit` (migrations `20261224180000`, `20261224181000`).
- `alerts_resolution_notes` CHECK: a resolved or closed alert must have notes (backstop for the service rule).

## The gate for prescriptions and records

This is the same layered gate as care updates (ADR 0010):

1. **Queries.** Family reads AND `{ status: 'approved', patient: { familyLinks: { some: { familyUserId, status: 'active' } } } }` with the caller's filters. A `status` sent by a family is ignored. Another patient's `patientId` → 404.
2. **Serializer.** `toFamilyPrescription` throws `NOT_FOUND` unless the row is approved, and list rows are filtered again. The family view has no `review`, reason, reviewer, `medicationDetails` or `publishedDirectly`.
3. **Downloads.** Family downloads go through the same gate. Pending, rejected, archived or another family's file → 404, with nothing signed and no audit row.
4. **Realtime and notifications.** `prescription:submitted` goes to `role:admin` only. `prescription:rejected` and its notification go to the doctor's user room only, never the family. `prescription:approved` reaches `patient:<id>:family` only from approve or a direct publish. Records are always published, and archived records are never listed or downloadable by anyone.

`approval-gate.test.ts` now serves prescription and record queries from in-memory tables through the same `where` evaluator. It covers every `status` value, no `patientId`, another family's patient, removed links, every download case, and a list query that returns too much.

## Prescriptions

- **Who may create.** An admin, or a doctor with a **current** assignment to the patient (otherwise 404). The `fileId` must be a `prescription` upload by the caller that is not yet attached (otherwise 400 `fileId: rx.file`). At least one of `medicines` / `medicationDetails` is required (`medicines: rx.medicines`). `prescribedOn` may not be after today (IST).
- **Direct publish.** An admin upload, or one by a doctor with `trustedPrescriber`, is stored `approved` with `publishedDirectly: true`. An admin upload records the admin as reviewer. There is no `approval_records` row, because no review decision was made, though the audit row records it. A direct publish sends `prescription:approved` and the family notification. The doctor is notified only when an admin approves *their* upload.
- **Approve / reject** follow the care-update command: `SELECT … FOR UPDATE`, current-state check, a version-guarded `UPDATE` (0 rows → `ALREADY_PROCESSED`), `approval_records` (`subject_type prescription`, the version decided), audit, then outbox. Reject requires a reason of 10–1000 characters.
- **Resubmit (PUT, doctor).** Only the doctor's own **rejected** prescription can be resubmitted; anyone else's → 404 and a pending one → `ALREADY_PROCESSED`. The `patientId` must match (`rx.patient`). The prescription goes back to `pending`, the version goes up, and the review is cleared. A new `fileId` is claimed and the old upload released, so the cleanup job can delete it. Admins get `prescription_submitted` ("Corrected and resubmitted").
- **File links are audited.** For admin and family views `fileUrl` is `''`. The file is opened through `GET …/download`, which writes an audit row (`download`, with role and fileId) in a transaction before signing. admin-web's prescription sheet and Documents tab use a `useOpenSigned` hook (it opens a blank tab synchronously so pop-up blockers allow it, then sets the signed URL). The doctor's own views (`mine`, create, PUT) carry a signed `fileUrl`, as care-mobile expects.
- **Notification preferences.** Family prescription and record notices honour `prescriptions`; admin `prescription_submitted` honours `prescriptions`.

**Open question (contract):** `medicationDetails` exists only on the doctor's `StaffPrescription`. When a doctor writes free text rather than a medicine list, the admin review sheet has no medicines to show. Adding `medicationDetails?` to the admin `Prescription` (and admin-web's sheet) is a contract change, left for a decision.

## Medical records

The admin `POST` claims a `medical_record` upload (`upload.required`), writes an audit row and publishes at once. It sends `record:published` to the family room and `record_published` to family members whose `prescriptions` preference is on *(mock: family-web groups records with prescriptions in its settings)*. `uploadedBy.role` is `doctor` or `admin`.

## Doctor visits

`POST /doctor-visits` (doctor, current assignment → else 404):

- `visitAt` may not be more than 10 minutes in the future;
- `followUpDate` must be after the visit's IST day;
- attachments are `doctor_visit_attachment` uploads by the caller (at most 5, unique);
- it writes an audit row (`doctor_visit`).

**Nobody is notified** and no event is sent *(mock: care-mobile's mock returns the record and does nothing else; the spec names no recipient)*.

## Alerts

- **Emergency** (staff, assigned patient → else 404):
  - Reference: `EM-YYMM-####` from the shared `alert_reference_seq`.
  - Content: photos are `emergency_photo` uploads by the caller. The title is "Emergency reported" *(mock)*. An optional `visitId` must be the caller's visit for that patient.
  - Location is stored only in the audit row's `changes`; the alert has no column for it.
  - Events: `alert:new` goes to `role:admin` and `patient:<id>:staff`.
  - Notifications: `emergency_reported` goes to **every admin first, then the patient's doctor** (spec: "admin and doctor, in that order"), skipping the reporter. The response's `notified` lists them in that order.
- **Emergencies ignore quiet preferences.** `emergency_reported` was removed from the admin preference map, so it is always pushed.
- **Push order.** The outbox publisher now collects a batch's `notification:new` ids and enqueues **one** `push.send` job `{ notificationIds }`, which sends them one after another, in outbox order. Separate jobs could interleave and send the doctor's push before the admin's.
- **Assign** (admin):
  - Assignees: active `admin`, `super_admin`, `caretaker`, `nurse` or `doctor`, because admin-web's picker lists admin users *(mock)*. Anyone else → `alert.assignee`.
  - Resolved or closed → `409 CONFLICT`. `open` → `assigned`.
  - It writes an `alert_events` row (note "Assigned to X — note") and an audit row, and sends `alert:status-changed` to admins, the staff room and the assignee.
  - `emergency_assigned` goes to the assignee (not when they assigned it to themselves). For emergencies it also goes to the reporter ("X is handling the emergency…") *(mock)*.
- **Status** (admin):
  - Allowed moves only: `open → assigned | in_progress`, `assigned → in_progress`, `in_progress → resolved`, `resolved → closed`. Anything else → `409 CONFLICT` with `details { from, to, allowed }`.
  - `resolved` needs `resolutionNotes` of at least 10 characters (`alert.resolutionRequired`), and stores the resolver and time. `assigned` through this endpoint needs an assignee.
  - Each move writes an `alert_events` row and an audit row (`status_change`). Resolving sends `concern_resolved` to the reporter.
- **List filters.** `status=active` and admin-web's `open` both mean open + assigned + in progress *(mock)*. `severity:asc` sorts most severe first.
- **Staff detail.** `GET /alerts/:id` returns only an alert the caller reported or one about a patient currently assigned to them; otherwise 404. Being the assignee alone does not grant access, because assignees are admins or the patient's own staff.
- **Never to families.** Alert events never go to a family room; families see a concern only inside an approved care update. The alert listeners were removed from family-web and family-mobile, and `docs/api/realtime.md` says so.

## /doctor/home

- `openEmergencies`: emergency alerts in an active status for patients assigned to the doctor (20 at most).
- Visits: the doctor's own visits (`visits.caretakerId = doctor`; scheduling a doctor creates their assignment). `todayVisits` is today's scheduled, in-progress and completed visits; `upcoming` is scheduled visits in the next 14 days (10 at most). `reason` is the visit's internal note *(mock)*.
- Prescription counts: `thisMonth` (created within the IST calendar month, as instants), `pending` and `needsCorrection` (rejected).
- Unread messages and notifications.

## Verified end to end (2026-12-24, real API + Supabase)

1. care-mobile as the doctor: Home loaded from `/doctor/home`, and the doctor uploaded a prescription.
2. admin-web: it appeared live, and the admin approved it.
3. family-web: it appeared live (toast) while hidden as pending, and downloaded. The audit row is `download · prescription · family`.
4. admin-web: a lab report was uploaded on the Documents tab. family-web Records showed it live, and the download was audited.
5. care-mobile as the caretaker: she reported an emergency with a photo (EM-2612-0002). admin-web showed it live. The console pushes went admin first, then doctor. The alert was assigned, moved to in progress, refused when resolving without notes, then resolved with notes. Events, audit rows and `concern_resolved` went to the reporter, and no alert event was addressed to a family room.
