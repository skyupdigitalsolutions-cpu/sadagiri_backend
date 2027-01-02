# API endpoints

Generated from `packages/contracts/src/endpoints.ts` by `node scripts/check-api-contract.mjs --docs`. Do not edit by hand.

Base path `/api/v1`. 126 endpoints. Conventions (envelope, errors, headers, pagination, uploads): [README.md](README.md). Real-time events: [realtime.md](realtime.md).

Access: `public` no sign-in · `any` any signed-in user · `admin` admin and super admin · `super_admin` · `staff` caretaker, nurse, doctor · `doctor` · `family`. ✱ = accepts `Idempotency-Key`.

## Auth (public)

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `POST /auth/login`<br>Sign in with mobile number and password | public | body: `LoginRequest` | `LoginResponse` | admin-web, family-web, care-mobile, family-mobile | 10 consecutive wrong passwords → ACCOUNT_LOCKED for 30 min (details.lockedUntil); separately 5 requests/min per IP → RATE_LIMITED (429). pending_approval → PENDING_APPROVAL, rejected → ACCOUNT_REJECTED, deactivated → ACCOUNT_DEACTIVATED. Web callers (no X-Platform header) also get the refresh token as an httpOnly cookie. Caretakers, after the password and account checks and on every platform (403, ADR 0016): no location → LOCATION_REQUIRED; mocked → LOCATION_MOCKED; accuracy missing or over 100 m → LOCATION_INACCURATE (details.accuracyMeters, requiredMeters); no locked place and lockLocation not true → LOCATION_NOT_LOCKED (no token); lockLocation true needs accuracy 50 m or better and locks the place; further than loginRadiusMeters from it → LOCATION_OUTSIDE (details.distanceMeters, radiusMeters). LOCATION_REQUIRED and LOCATION_NOT_LOCKED do not count against the 5 per minute. |
| `POST /auth/refresh-token`<br>Swap a refresh token for a new access token | public | body: `RefreshRequest` | `RefreshResponse` | admin-web, family-web, care-mobile, family-mobile | Token from the body first, else the httpOnly cookie (web). Rotates the token; a reused one revokes all of that user's sessions. Deactivated users get ACCOUNT_DEACTIVATED. A caretaker session without a passed location check today (India date) gets the sign-in location rules first (LOCATION_REQUIRED, LOCATION_MOCKED, LOCATION_INACCURATE, LOCATION_NOT_LOCKED, LOCATION_OUTSIDE; 403): a failed check does not rotate the token or end the session, so the same token works with a good location. |
| `POST /auth/logout`<br>Revoke this device's session | any | body: `{ refreshToken?: string }` | `void` | admin-web, family-web, care-mobile, family-mobile | Also clears the cookie on web. |
| `POST /auth/forgot-password`<br>Send a 6-digit OTP by SMS | public | body: `ForgotPasswordRequest` | `ForgotPasswordResponse` | admin-web, family-web, care-mobile, family-mobile | Same answer whether or not the number exists. 3 per hour → OTP_LIMIT. |
| `POST /auth/verify-otp`<br>Check the OTP and get a reset token | public | body: `VerifyOtpRequest` | `VerifyOtpResponse` | admin-web, family-web, care-mobile, family-mobile | INVALID_OTP (details.attemptsLeft), OTP_EXPIRED. Reset token valid 5 min. |
| `POST /auth/reset-password`<br>Set a new password with the reset token | public | body: `ResetPasswordRequest` | `{ message: string }` | admin-web, family-web, care-mobile, family-mobile | Signs out every session of the user. |
| `GET /auth/check-mobile`<br>Is this mobile free for a new account? | public | query: number | `{ available: boolean }` | family-web, care-mobile, family-mobile |  |
| `GET /auth/check-email`<br>Is this email free for a new account? | public | query: email | `{ available: boolean }` | family-web, family-mobile |  |
| `GET /auth/check-registration`<br>Is this doctor registration number free? | public | query: number | `{ available: boolean }` | care-mobile | number = the medical council registration number (5–20 letters/digits, case-insensitive). Also false while a registration with this number is pending. |
| `POST /auth/register` ✱<br>Family member asks for access to a patient | public | body: `FamilyRegisterRequest` | `FamilyRegisterResponse` | family-web, family-mobile | Creates the user (pending_approval) and a pending family link. PATIENT_LINKED / FAMILY_LIMIT_REACHED if the patient already has a family member. |
| `POST /auth/register/staff` ✱<br>Caretaker, nurse or doctor registers | public | body: `StaffRegisterRequest` | `StaffRegisterResponse` | care-mobile | DUPLICATE_MOBILE, DUPLICATE_ID, DUPLICATE_REGISTRATION (doctors). |
| `GET /auth/registration-status`<br>Where a self-registration stands | public | query: mobile | `RegistrationStatus` | care-mobile, family-mobile | Rate-limited by IP. role is `family` for family requests. |
| `GET /app/config`<br>Mobile app config: minimum version, check-in radius, support contacts | public | — | `AppConfig` | care-mobile, family-mobile |  |

## Current user

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /users/me`<br>My profile | staff, family | — | family: `FamilyProfile`<br>staff: `StaffProfile` | family-web, care-mobile, family-mobile |  |
| `PUT /users/me`<br>Admin edits own name and email | admin | body: `{ fullName: string; email: string }` | `{ fullName: string; email: string }` | admin-web | Care team and family change details through admin (change requests / support). |
| `PUT /users/me/change-password`<br>Change password | any | body: `ChangePasswordRequest` | `{ message: string }` | admin-web, family-web, care-mobile, family-mobile | fieldErrors: currentPassword → password.current (wrong), newPassword → password.same. Other sessions are revoked. |
| `POST /users/me/change-requests`<br>Ask admin to change mobile, address, qualification or photo | staff | body: `ProfileChangeRequest` | `ProfileChangeRequest` | care-mobile |  |
| `GET /users/me/notification-preferences`<br>My notification settings | admin, family | — | admin: `NotificationPreferences`<br>family: `FamilyNotificationPreferences` | admin-web, family-web, family-mobile |  |
| `PUT /users/me/notification-preferences`<br>Save notification settings | admin, family | body: `NotificationPreferences \| FamilyNotificationPreferences` | admin: `NotificationPreferences`<br>family: `FamilyNotificationPreferences` | admin-web, family-web, family-mobile |  |
| `POST /users/me/fcm-token`<br>Register this device for push | staff, family | body: `DeviceRegistration` | `void` | care-mobile, family-mobile | Upsert by token; moves the token to this user if it belonged to another. |
| `DELETE /users/me/fcm-token/:token`<br>Stop push to this device (sign-out) | staff, family | — | `void` | care-mobile, family-mobile |  |

## Home screens

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /dashboard/stats`<br>Admin dashboard counters | admin | — | `DashboardStats` | admin-web |  |
| `GET /dashboard/visit-chart`<br>Visits per day | admin | query: days | `VisitChartPoint[]` | admin-web |  |
| `GET /dashboard/approval-chart`<br>Approved vs rejected per week | admin | query: weeks | `ApprovalChartPoint[]` | admin-web |  |
| `GET /dashboard/task-completion`<br>Task completion by category | admin | — | `TaskCompletion` | admin-web |  |
| `GET /dashboard/recent-activity`<br>Latest activity feed | admin | query: limit | `Activity[]` | admin-web |  |
| `GET /staff/home`<br>Care team home: today's visits, counts, alerts | staff | — | `StaffHome` | care-mobile |  |
| `GET /doctor/home`<br>Doctor home: patients, pending prescriptions | doctor | — | `DoctorHome` | care-mobile |  |
| `GET /family/dashboard`<br>Family home for the linked patient | family | query: patientId | `FamilyDashboard` | family-web, family-mobile | Only approved care updates; 404 for any other patient. |

## Patients

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /patients`<br>Patient list | admin | query: PatientListQuery | `Paged&lt;PatientListItem&gt;` | admin-web |  |
| `POST /patients`<br>Add a patient | admin | body: `PatientUpsertRequest` | `PatientDetail` | admin-web | DUPLICATE_PATIENT (same name + date of birth). patientCode is assigned by the server. |
| `GET /patients/:id`<br>Patient profile | admin, staff | — | admin: `PatientDetail`<br>staff: `StaffPatientProfile` | admin-web, care-mobile | Staff: assigned patients only (404 otherwise). |
| `PUT /patients/:id`<br>Edit a patient | admin | body: `PatientUpsertRequest` | `PatientDetail` | admin-web | Send the version from PatientDetail; a stale one → VERSION_CONFLICT. |
| `GET /patients/:id/vitals`<br>Vitals from approved updates | admin | query: days | `Array&lt;VitalsRecord & { date: string }&gt;` | admin-web |  |
| `GET /patients/:id/visits`<br>A patient's upcoming or past visits | admin | query: scope (upcoming\|past), limit | `Visit[]` | admin-web |  |
| `GET /patients/:id/care-team`<br>Who looks after the patient | family | — | `CareTeam` | family-web, family-mobile |  |
| `GET /patients/check-mobile`<br>Is a patient contact number already used? | admin | query: number, excludeId | `CheckMobileResponse` | admin-web |  |
| `GET /patients/check-duplicate`<br>Same name and date of birth? | admin | query: name, dob, excludeId | `CheckDuplicateResponse` | admin-web |  |
| `GET /patients/lookup`<br>Patient picker | admin | query: search | `PatientOption[]` | admin-web |  |
| `GET /patients/search`<br>Find a patient while requesting family access | public | query: q, limit | `PatientSearchResult[]` | family-web, family-mobile | Minimal fields only (name, code, area, hasLinkedFamily). Rate-limited. |
| `GET /patients/assigned`<br>My assigned patients | staff | query: q | `AssignedPatient[]` | care-mobile |  |

## Care team and family accounts (admin)

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /caretakers`<br>Care team list (caretakers, nurses, doctors) | admin | query: StaffListQuery | `Paged&lt;StaffMember&gt;` | admin-web |  |
| `POST /caretakers`<br>Add a care team member (active at once) | admin | body: `StaffCreateRequest` | `StaffMember` | admin-web |  |
| `GET /caretakers/:id`<br>Care team member profile | admin | — | `StaffDetail` | admin-web | documents: kind, file name, type, size, upload date only (no links). |
| `GET /caretakers/:id/documents/:kind`<br>Signed URL to view an uploaded document | admin | — | `SignedUrl` | admin-web | kind: id_document. Valid for 5 minutes at most. Logged in the audit trail. Unknown member, kind or missing file → NOT_FOUND. |
| `POST /caretakers/:id/approve`<br>Approve a registration | admin | — | `{ status: string }` | admin-web | DOCUMENTS_MISSING when a self-registered applicant has no government ID file. |
| `POST /caretakers/:id/reject`<br>Reject a registration | admin | body: `{ reason: string }` | `{ status: string }` | admin-web |  |
| `PUT /caretakers/:id/deactivate`<br>Deactivate | admin | — | `{ status: string }` | admin-web | Revokes sessions; emits account:deactivated. |
| `PUT /caretakers/:id/reactivate`<br>Reactivate | admin | — | `{ status: string }` | admin-web |  |
| `GET /caretakers/:id/login-location`<br>Caretaker sign-in location: locked place, distance to patients, latest 30 checks | admin | — | `CaretakerLoginLocation` | admin-web | Caretakers only: any other account → NOT_FOUND. |
| `POST /caretakers/:id/login-location/reset`<br>Clear the locked sign-in place and end the caretaker's sessions | admin | body: `{ reason: string }` | `CaretakerLoginLocation` | admin-web | They lock a new place at their next sign-in. Audited with the reason, never coordinates. |
| `POST /caretakers/:id/login-location/allow-today`<br>Let the caretaker sign in from anywhere until midnight (India) | admin | body: `{ reason: string }` | `CaretakerLoginLocation` | admin-web | For hospital days or a broken GPS. Audited with the reason. |
| `GET /caretakers/check-mobile`<br>Is this mobile free? | admin | query: number | `{ available: boolean }` | admin-web |  |
| `GET /staff/lookup`<br>Staff picker | admin | query: role | `Array&lt;Ref & { role: StaffRole }&gt;` | admin-web |  |
| `GET /family-members`<br>Family accounts | admin | query: FamilyListQuery | `Paged&lt;FamilyMember&gt;` | admin-web |  |
| `POST /family-members`<br>Add a family member (active at once) | admin | body: `FamilyCreateRequest` | `FamilyMember` | admin-web | FAMILY_LIMIT_REACHED if the patient already has one. |
| `GET /family-members/:id`<br>Family member for review | admin | — | `FamilyMemberDetail` | admin-web | documents: kind, file name, type, size, upload date only (no links). |
| `GET /family-members/:id/documents/:kind`<br>Signed URL to view an uploaded document | admin | — | `SignedUrl` | admin-web | kind: id_document \| relationship_proof. Valid for 5 minutes at most. Logged in the audit trail. Unknown member, kind or missing file → NOT_FOUND. |
| `POST /family-members/:id/approve`<br>Approve an access request | admin | — | `{ status: string }` | admin-web | DOCUMENTS_MISSING when a self-registered applicant lacks the ID or relationship proof file. |
| `POST /family-members/:id/reject`<br>Reject an access request | admin | body: `{ reason: string }` | `{ status: string }` | admin-web |  |
| `PUT /family-members/:id/deactivate`<br>Deactivate | admin | — | `{ status: string }` | admin-web | Emits account:deactivated. |
| `PUT /family-members/:id/reactivate`<br>Reactivate | admin | — | `{ status: string }` | admin-web |  |
| `DELETE /family-members/:id/unlink`<br>Remove access to the patient | admin | — | `void` | admin-web | Emits family:access-revoked. |
| `GET /family-members/check-mobile`<br>Is this mobile free? | admin | query: number | `{ available: boolean }` | admin-web |  |
| `GET /admin-users`<br>Admin accounts | super_admin | — | `Paged&lt;AdminUser&gt;` | admin-web |  |
| `POST /admin-users`<br>Invite an admin | super_admin | body: `{ fullName: string; mobile: string; email: string; role: 'admin' \| 'super_admin' }` | `AdminUser` | admin-web |  |

## Care plans

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /care-plans`<br>Care plans | admin | query: patientId, status, search, sort, page, limit (default 20, max 100) | `Paged&lt;CarePlan&gt;` | admin-web |  |
| `POST /care-plans`<br>Create a care plan | admin | body: `CarePlanUpsertRequest` | `CarePlan` | admin-web |  |
| `GET /care-plans/:id`<br>Care plan with tasks | admin | — | `CarePlan` | admin-web |  |
| `PUT /care-plans/:id`<br>Edit a care plan | admin | body: `CarePlanUpsertRequest & { status?: CarePlan['status'] }` | `CarePlan` | admin-web |  |
| `POST /care-plans/:id/clone`<br>Copy a plan to another patient | admin | body: `{ targetPatientId: string; name: string }` | `CarePlan` | admin-web |  |

## Visits

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /visits`<br>Visits | admin, staff, family | query: admin: from, to, status, caretakerId, search, limit · staff: StaffVisitQuery (scope today\|week\|past) · family: patientId, familyView, scope (upcoming\|past) or from+to, sort, page, limit | admin: `Paged&lt;Visit&gt;`<br>family: `Paged&lt;Visit&gt;`<br>staff: `Paged&lt;StaffVisit&gt;` | admin-web, family-web, care-mobile, family-mobile | Staff see only their own visits; family only the linked patient, without internal notes or locations. |
| `POST /visits`<br>Schedule a visit (optionally recurring) | admin | body: `VisitCreateRequest` | `{ created: number; first: Visit }` | admin-web | VISIT_OVERLAP if the staff member is busy. Emits visit:scheduled. |
| `GET /visits/:id`<br>Visit with patient, tasks and doctor | staff | — | `StaffVisitDetail` | care-mobile |  |
| `PUT /visits/:id/cancel`<br>Cancel a visit | admin | body: `{ reason: string }` | `{ status: string }` | admin-web | Emits visit:cancelled. |
| `POST /visits/:id/check-in` ✱<br>Start the visit | staff | body: `CheckInRequest` | `CheckInResponse` | care-mobile | withinRadius uses settings.system.checkInRadiusMeters. Emits visit:status-changed. |
| `POST /visits/:id/check-out` ✱<br>End the visit | staff | body: `CheckInRequest` | `CheckInResponse` | care-mobile |  |
| `GET /visits/calendar`<br>Month view: visit count per day | family | query: patientId, month, year | `VisitCalendarDay[]` | family-web, family-mobile |  |
| `GET /visits/check-overlap`<br>Would this slot clash? | admin | query: caretakerId, date, startTime, endTime | `VisitConflict` | admin-web |  |
| `GET /visits/live`<br>Visits in progress now | admin | — | `Visit[]` | admin-web |  |

## Care updates and approvals

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /care-updates`<br>Care updates | admin, family | query: patientId, status (pending_approval\|approved\|rejected\|all), kind (visit\|task), sort, startDate, endDate, category (comma-separated TASK_CATEGORIES), page, limit (default 20, max 100) | `Paged&lt;CareUpdate&gt;` | admin-web, family-web, family-mobile | Family: status is forced to approved whatever is sent. |
| `POST /care-updates` ✱<br>Submit a visit report for approval | staff | body: `CareUpdateSubmitRequest` | `StaffCareUpdate` | care-mobile | One live visit report per visit (task updates do not count). Tasks already sent and pending or approved count as done. Ends an in-progress visit. Emits care-update:submitted to admins. |
| `POST /care-updates/task` ✱<br>Send one care plan task for approval while the visit runs | staff | body: `CareUpdateTaskSubmitRequest` | `StaffCareUpdate` | care-mobile | Own in-progress or completed visit (404 / CONFLICT / VISIT_CLOSED otherwise). Does not end the visit. One update per task per visit: CONFLICT with details { careUpdateId, status }. 0–3 photos. ADR 0017. |
| `PUT /care-updates/:id/task` ✱<br>Fix and send again a rejected task update | staff | body: `CareUpdateTaskResubmitRequest` | `StaffCareUpdate` | care-mobile | Only when rejected (also after a withdraw, which it clears). Earlier photos stay, 3 in total. VERSION_CONFLICT as for PUT /care-updates/:id. |
| `POST /care-updates/:id/withdraw`<br>Withdraw a rejected task update ("I did not do this task") | staff | — | `StaffCareUpdate` | care-mobile | Own rejected task update only (ALREADY_PROCESSED otherwise). Leaves "needs changes". |
| `GET /care-updates/:id`<br>One care update | admin, staff, family | — | admin: `CareUpdateDetail`<br>family: `CareUpdate`<br>staff: `StaffCareUpdate` | admin-web, family-web, care-mobile, family-mobile | Family: 404 unless approved and for the linked patient. Staff: own updates only. |
| `PUT /care-updates/:id` ✱<br>Fix and resubmit a rejected update | staff | body: `CareUpdateResubmitRequest` | `StaffCareUpdate` | care-mobile | Only when rejected, visit reports only (a task update → CONFLICT; use PUT /care-updates/:id/task). VERSION_CONFLICT if clientUpdatedAt is stale. |
| `POST /care-updates/:id/approve` ✱<br>Approve: publish to family | admin | — | `CareUpdate` | admin-web | ALREADY_PROCESSED unless pending. Emits care-update:approved to the patient room. |
| `POST /care-updates/:id/reject` ✱<br>Reject with a reason | admin | body: `RejectRequest` | `CareUpdate` | admin-web | Emits care-update:rejected to the caretaker. |
| `GET /care-updates/:id/history`<br>Submissions and decisions for this update | admin | — | `CareUpdateHistoryEntry[]` | admin-web |  |
| `GET /care-updates/counts`<br>Counts per status | admin | — | `Record&lt;'all' \| 'pending_approval' \| 'approved' \| 'rejected', number&gt;` | admin-web |  |
| `GET /care-updates/mine`<br>My submitted updates | staff | query: status, kind (visit\|task), page, limit (default 20, max 100) | `Paged&lt;StaffCareUpdate&gt;` | care-mobile |  |
| `GET /care-updates/mine/counts`<br>My counts per status | staff | — | `Record&lt;'all' \| 'pending_approval' \| 'approved' \| 'rejected', number&gt;` | care-mobile |  |

## Doctors: prescriptions, visit records, medical records

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /prescriptions`<br>Prescriptions | admin, family | query: patientId, status, search, sort, startDate, endDate, page, limit (default 20, max 100) | `Paged&lt;Prescription&gt;` | admin-web, family-web, family-mobile | Family: approved only. |
| `POST /prescriptions` ✱<br>Upload a prescription | admin, doctor | body: `PrescriptionCreateRequest` | admin: `Prescription`<br>staff: `StaffPrescription` | admin-web, care-mobile | fileId from POST /uploads (context prescription). Admin uploads and trusted prescribers publish at once; others wait for approval. |
| `PUT /prescriptions/:id` ✱<br>Fix and resubmit a rejected prescription | doctor | body: `PrescriptionCreateRequest` | `StaffPrescription` | care-mobile |  |
| `POST /prescriptions/:id/approve`<br>Approve a prescription | admin | — | `Prescription` | admin-web | Emits prescription:approved. |
| `POST /prescriptions/:id/reject`<br>Reject a prescription | admin | body: `{ reason: string }` | `Prescription` | admin-web |  |
| `GET /prescriptions/:id/download`<br>Signed URL for the file | admin, family | — | `SignedUrl` | admin-web, family-web, family-mobile | Logged in the audit trail. |
| `GET /prescriptions/mine`<br>My uploads | doctor | query: status, page, limit (default 20, max 100) | `Paged&lt;StaffPrescription&gt;` | care-mobile |  |
| `POST /doctor-visits` ✱<br>Record a doctor visit | doctor | body: `DoctorVisitRequest` | `DoctorVisitRecord` | care-mobile |  |
| `GET /medical-records`<br>Medical records of a patient (family: their linked patient) | admin, family | query: patientId, familyView, type, search, startDate, endDate, page, limit (default 20, max 100) | `Paged&lt;MedicalRecord&gt;` | admin-web, family-web, family-mobile | Archived records are never listed. Admin: patientId required. |
| `POST /medical-records` ✱<br>Upload a medical record (published to the family at once) | admin | body: `MedicalRecordCreateRequest` | `MedicalRecord` | admin-web | fileId from POST /uploads (context medical_record). Emits record:published to the family room. |
| `GET /medical-records/:id/download`<br>Signed URL for the file | admin, family | — | `SignedUrl` | admin-web, family-web, family-mobile | Logged in the audit trail. |

## Alerts

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /alerts`<br>Concerns and emergencies | admin | query: AlertListQuery | `Paged&lt;Alert&gt;` | admin-web |  |
| `GET /alerts/:id`<br>An emergency I reported or was told about | staff | — | `StaffAlertDetail` | care-mobile |  |
| `GET /alerts/:id/assignees`<br>Who this alert can be assigned to | admin | — | `AlertAssignee[]` | admin-web | Active admins, then doctors and nurses currently assigned to the alert's patient. |
| `PUT /alerts/:id/assign`<br>Assign to a staff member | admin | body: `{ assignedTo: string; note?: string }` | `Alert` | admin-web | assignedTo must be one of GET /alerts/:id/assignees. Emits alert:status-changed. |
| `PUT /alerts/:id/status`<br>Move to in progress / resolved / closed | admin | body: `{ status: Alert['status']; resolutionNotes?: string }` | `Alert` | admin-web | resolutionNotes required for resolved. |
| `POST /alerts/emergency` ✱<br>Report an emergency | staff | body: `EmergencyReportRequest` | `EmergencyReportResponse` | care-mobile | Emits alert:new to admins and pushes to the patient's doctor. |

## Messages

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /conversations`<br>My conversations | any | query: search, page, limit (default 20, max 100) | `Paged&lt;Conversation&gt;` | admin-web, family-web, care-mobile, family-mobile | Most recent first. |
| `POST /conversations`<br>Start (or reopen) a conversation with a care team member or admin | family | body: `StartConversationRequest` | `Conversation` | family-web, family-mobile | Returns the existing one if there is one. |
| `GET /conversations/:id/messages`<br>Messages, newest first | any | query: page, limit (default 20, max 100) | `Paged&lt;Message&gt;` | admin-web, family-web, care-mobile, family-mobile | Page 1 = most recent. Participants only. |
| `POST /conversations/:id/messages` ✱<br>Send a message | any | body: `SendMessageRequest` | `Message` | admin-web, family-web, care-mobile, family-mobile | Emits message:new to the conversation room. |
| `PUT /conversations/:id/read`<br>Mark the conversation read | any | — | `void` | admin-web, family-web, care-mobile, family-mobile | Emits message:read. |

## Notifications

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /notifications`<br>My notifications | any | query: category, read, sort, page, limit (default 20, max 100) | `Paged&lt;Notification&gt;` | admin-web, family-web, care-mobile, family-mobile | category filters by NOTIFICATION_CATEGORY[type]. |
| `GET /notifications/unread-count`<br>Badge count | any | — | `{ count: number }` | admin-web, family-web, care-mobile, family-mobile |  |
| `PUT /notifications/:id/read`<br>Mark one read | any | — | `void` | admin-web, family-web, care-mobile, family-mobile |  |
| `PUT /notifications/mark-all-read`<br>Mark all read | any | — | `void` | admin-web, family-web, care-mobile, family-mobile |  |

## Reports, settings, audit

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `GET /reports/:type`<br>Admin report (type from REPORT_TYPES) | admin | query: ReportQuery | `ReportResult` | admin-web |  |
| `GET /reports`<br>Patient summary for the family | family | query: patientId, type=patient_summary, startDate, endDate | `FamilyReport` | family-web, family-mobile | A different route from /reports/:type. |
| `GET /reports/export`<br>CSV download | admin, family | query: type, format=csv, plus the report's own filters | `file` | admin-web, family-web, family-mobile | text/csv with Content-Disposition. Family: patient_summary for the linked patient only. |
| `GET /settings/system`<br>System settings | super_admin | — | `SystemSettings` | admin-web |  |
| `PUT /settings/system`<br>Save system settings | super_admin | body: `SystemSettings` | `SystemSettings` | admin-web |  |
| `GET /audit-logs`<br>Audit trail | super_admin | query: search, page, limit (default 20, max 100) | `Paged&lt;AuditLog&gt;` | admin-web |  |

## Files

| Endpoint | Access | Request | Response (`data`) | Called by | Notes |
|---|---|---|---|---|---|
| `POST /uploads`<br>Upload a file (multipart: file, context) | public, any | body: `multipart: file + context (UploadContext)` | `UploadedFile` | admin-web, family-web, care-mobile, family-mobile | JPEG/PNG/PDF only, checked from the bytes. 5 MB photos, 10 MB documents. Without sign-in only the registration files: id_document, relationship_proof and profile_photo (min 200 × 200), 10 per hour per IP. |
