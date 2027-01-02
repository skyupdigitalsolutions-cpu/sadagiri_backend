/**
 * Every REST endpoint of the Family Connect API: the list the backend implements and the frontends call.
 *
 * - Paths are relative to `/api/v1`. Every JSON response is wrapped: `{ success: true, data, pagination? }`
 *   (see envelope.ts); `response` names the type of `data`. `Paged<X>` = `data: X[]` plus `pagination`.
 * - `response` is either one type, or one type per caller group when the shape depends on who asks
 *   (`admin` = admin + super_admin, `staff` = caretaker + nurse + doctor, `family`).
 * - Type names refer to exports of `@fc/contracts`. Inline shapes are written the way the frontends write them.
 * - `scripts/check-api-contract.mjs` fails when a frontend calls something that is not here, or expects a
 *   different response or body type, or a mock is missing. `docs/api/endpoints.md` is generated from this file.
 */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
/** Who may call it. `admin` includes super_admin; `staff` = caretaker, nurse and doctor. */
export type Access = 'public' | 'any' | 'admin' | 'super_admin' | 'staff' | 'doctor' | 'family';
export type CallerGroup = 'admin' | 'staff' | 'family';

export interface EndpointSpec {
  method: HttpMethod;
  path: string;
  access: readonly Access[];
  summary: string;
  /** Type of `data`. `void` = `data: null`. `file` = not JSON (CSV download). */
  response: string | Partial<Record<CallerGroup, string>>;
  body?: string;
  /** Query parameters: a contract type, or the parameter list. */
  query?: string;
  /** Repeated requests with the same `Idempotency-Key` header return the first result (24 h). */
  idempotent?: true;
  notes?: string;
}

const PAGE = 'page, limit (default 20, max 100)';

export const ENDPOINTS: readonly EndpointSpec[] = [
  /* ───────────── Auth (public) ───────────── */
  {
    method: 'POST', path: '/auth/login', access: ['public'], summary: 'Sign in with mobile number and password',
    body: 'LoginRequest', response: 'LoginResponse',
    notes: '10 consecutive wrong passwords → ACCOUNT_LOCKED for 30 min (details.lockedUntil); separately 5 requests/min per IP → RATE_LIMITED (429). pending_approval → PENDING_APPROVAL, rejected → ACCOUNT_REJECTED, deactivated → ACCOUNT_DEACTIVATED. Web callers (no X-Platform header) also get the refresh token as an httpOnly cookie. Caretakers, after the password and account checks and on every platform (403, ADR 0016): no location → LOCATION_REQUIRED; mocked → LOCATION_MOCKED; accuracy missing or over 100 m → LOCATION_INACCURATE (details.accuracyMeters, requiredMeters); no locked place and lockLocation not true → LOCATION_NOT_LOCKED (no token); lockLocation true needs accuracy 50 m or better and locks the place; further than loginRadiusMeters from it → LOCATION_OUTSIDE (details.distanceMeters, radiusMeters). LOCATION_REQUIRED and LOCATION_NOT_LOCKED do not count against the 5 per minute.',
  },
  {
    method: 'POST', path: '/auth/refresh-token', access: ['public'], summary: 'Swap a refresh token for a new access token',
    body: 'RefreshRequest', response: 'RefreshResponse',
    notes: 'Token from the body first, else the httpOnly cookie (web). Rotates the token; a reused one revokes all of that user\'s sessions. Deactivated users get ACCOUNT_DEACTIVATED. A caretaker session without a passed location check today (India date) gets the sign-in location rules first (LOCATION_REQUIRED, LOCATION_MOCKED, LOCATION_INACCURATE, LOCATION_NOT_LOCKED, LOCATION_OUTSIDE; 403): a failed check does not rotate the token or end the session, so the same token works with a good location.',
  },
  { method: 'POST', path: '/auth/logout', access: ['any'], summary: 'Revoke this device\'s session', body: '{ refreshToken?: string }', response: 'void', notes: 'Also clears the cookie on web.' },
  { method: 'POST', path: '/auth/forgot-password', access: ['public'], summary: 'Send a 6-digit OTP by SMS', body: 'ForgotPasswordRequest', response: 'ForgotPasswordResponse', notes: 'Same answer whether or not the number exists. 3 per hour → OTP_LIMIT.' },
  { method: 'POST', path: '/auth/verify-otp', access: ['public'], summary: 'Check the OTP and get a reset token', body: 'VerifyOtpRequest', response: 'VerifyOtpResponse', notes: 'INVALID_OTP (details.attemptsLeft), OTP_EXPIRED. Reset token valid 5 min.' },
  { method: 'POST', path: '/auth/reset-password', access: ['public'], summary: 'Set a new password with the reset token', body: 'ResetPasswordRequest', response: '{ message: string }', notes: 'Signs out every session of the user.' },
  { method: 'GET', path: '/auth/check-mobile', access: ['public'], summary: 'Is this mobile free for a new account?', query: 'number', response: '{ available: boolean }' },
  { method: 'GET', path: '/auth/check-email', access: ['public'], summary: 'Is this email free for a new account?', query: 'email', response: '{ available: boolean }' },
  { method: 'GET', path: '/auth/check-registration', access: ['public'], summary: 'Is this doctor registration number free?', query: 'number', response: '{ available: boolean }', notes: 'number = the medical council registration number (5–20 letters/digits, case-insensitive). Also false while a registration with this number is pending.' },
  { method: 'POST', path: '/auth/register', access: ['public'], summary: 'Family member asks for access to a patient', body: 'FamilyRegisterRequest', response: 'FamilyRegisterResponse', idempotent: true, notes: 'Creates the user (pending_approval) and a pending family link. PATIENT_LINKED / FAMILY_LIMIT_REACHED if the patient already has a family member.' },
  { method: 'POST', path: '/auth/register/staff', access: ['public'], summary: 'Caretaker, nurse or doctor registers', body: 'StaffRegisterRequest', response: 'StaffRegisterResponse', idempotent: true, notes: 'DUPLICATE_MOBILE, DUPLICATE_ID, DUPLICATE_REGISTRATION (doctors).' },
  { method: 'GET', path: '/auth/registration-status', access: ['public'], summary: 'Where a self-registration stands', query: 'mobile', response: 'RegistrationStatus', notes: 'Rate-limited by IP. role is `family` for family requests.' },
  { method: 'GET', path: '/app/config', access: ['public'], summary: 'Mobile app config: minimum version, check-in radius, support contacts', response: 'AppConfig' },

  /* ───────────── Current user ───────────── */
  { method: 'GET', path: '/users/me', access: ['staff', 'family'], summary: 'My profile', response: { family: 'FamilyProfile', staff: 'StaffProfile' } },
  { method: 'PUT', path: '/users/me', access: ['admin'], summary: 'Admin edits own name and email', body: '{ fullName: string; email: string }', response: '{ fullName: string; email: string }', notes: 'Care team and family change details through admin (change requests / support).' },
  { method: 'PUT', path: '/users/me/change-password', access: ['any'], summary: 'Change password', body: 'ChangePasswordRequest', response: '{ message: string }', notes: 'fieldErrors: currentPassword → password.current (wrong), newPassword → password.same. Other sessions are revoked.' },
  { method: 'POST', path: '/users/me/change-requests', access: ['staff'], summary: 'Ask admin to change mobile, address, qualification or photo', body: 'ProfileChangeRequest', response: 'ProfileChangeRequest' },
  {
    method: 'GET', path: '/users/me/notification-preferences', access: ['admin', 'family'], summary: 'My notification settings',
    response: { admin: 'NotificationPreferences', family: 'FamilyNotificationPreferences' },
  },
  {
    method: 'PUT', path: '/users/me/notification-preferences', access: ['admin', 'family'], summary: 'Save notification settings',
    body: 'NotificationPreferences | FamilyNotificationPreferences', response: { admin: 'NotificationPreferences', family: 'FamilyNotificationPreferences' },
  },
  { method: 'POST', path: '/users/me/fcm-token', access: ['staff', 'family'], summary: 'Register this device for push', body: 'DeviceRegistration', response: 'void', notes: 'Upsert by token; moves the token to this user if it belonged to another.' },
  { method: 'DELETE', path: '/users/me/fcm-token/:token', access: ['staff', 'family'], summary: 'Stop push to this device (sign-out)', response: 'void' },

  /* ───────────── Home screens ───────────── */
  { method: 'GET', path: '/dashboard/stats', access: ['admin'], summary: 'Admin dashboard counters', response: 'DashboardStats' },
  { method: 'GET', path: '/dashboard/visit-chart', access: ['admin'], summary: 'Visits per day', query: 'days', response: 'VisitChartPoint[]' },
  { method: 'GET', path: '/dashboard/approval-chart', access: ['admin'], summary: 'Approved vs rejected per week', query: 'weeks', response: 'ApprovalChartPoint[]' },
  { method: 'GET', path: '/dashboard/task-completion', access: ['admin'], summary: 'Task completion by category', response: 'TaskCompletion' },
  { method: 'GET', path: '/dashboard/recent-activity', access: ['admin'], summary: 'Latest activity feed', query: 'limit', response: 'Activity[]' },
  { method: 'GET', path: '/staff/home', access: ['staff'], summary: 'Care team home: today\'s visits, counts, alerts', response: 'StaffHome' },
  { method: 'GET', path: '/doctor/home', access: ['doctor'], summary: 'Doctor home: patients, pending prescriptions', response: 'DoctorHome' },
  { method: 'GET', path: '/family/dashboard', access: ['family'], summary: 'Family home for the linked patient', query: 'patientId', response: 'FamilyDashboard', notes: 'Only approved care updates; 404 for any other patient.' },

  /* ───────────── Patients ───────────── */
  { method: 'GET', path: '/patients', access: ['admin'], summary: 'Patient list', query: 'PatientListQuery', response: 'Paged<PatientListItem>' },
  { method: 'POST', path: '/patients', access: ['admin'], summary: 'Add a patient', body: 'PatientUpsertRequest', response: 'PatientDetail', notes: 'DUPLICATE_PATIENT (same name + date of birth). patientCode is assigned by the server.' },
  {
    method: 'GET', path: '/patients/:id', access: ['admin', 'staff'], summary: 'Patient profile',
    response: { admin: 'PatientDetail', staff: 'StaffPatientProfile' }, notes: 'Staff: assigned patients only (404 otherwise).',
  },
  { method: 'PUT', path: '/patients/:id', access: ['admin'], summary: 'Edit a patient', body: 'PatientUpsertRequest', response: 'PatientDetail', notes: 'Send the version from PatientDetail; a stale one → VERSION_CONFLICT.' },
  { method: 'GET', path: '/patients/:id/vitals', access: ['admin'], summary: 'Vitals from approved updates', query: 'days', response: 'Array<VitalsRecord & { date: string }>' },
  { method: 'GET', path: '/patients/:id/visits', access: ['admin'], summary: 'A patient\'s upcoming or past visits', query: 'scope (upcoming|past), limit', response: 'Visit[]' },
  { method: 'GET', path: '/patients/:id/care-team', access: ['family'], summary: 'Who looks after the patient', response: 'CareTeam' },
  { method: 'GET', path: '/patients/check-mobile', access: ['admin'], summary: 'Is a patient contact number already used?', query: 'number, excludeId', response: 'CheckMobileResponse' },
  { method: 'GET', path: '/patients/check-duplicate', access: ['admin'], summary: 'Same name and date of birth?', query: 'name, dob, excludeId', response: 'CheckDuplicateResponse' },
  { method: 'GET', path: '/patients/lookup', access: ['admin'], summary: 'Patient picker', query: 'search', response: 'PatientOption[]' },
  { method: 'GET', path: '/patients/search', access: ['public'], summary: 'Find a patient while requesting family access', query: 'q, limit', response: 'PatientSearchResult[]', notes: 'Minimal fields only (name, code, area, hasLinkedFamily). Rate-limited.' },
  { method: 'GET', path: '/patients/assigned', access: ['staff'], summary: 'My assigned patients', query: 'q', response: 'AssignedPatient[]' },

  /* ───────────── Care team and family accounts (admin) ───────────── */
  { method: 'GET', path: '/caretakers', access: ['admin'], summary: 'Care team list (caretakers, nurses, doctors)', query: 'StaffListQuery', response: 'Paged<StaffMember>' },
  { method: 'POST', path: '/caretakers', access: ['admin'], summary: 'Add a care team member (active at once)', body: 'StaffCreateRequest', response: 'StaffMember' },
  { method: 'GET', path: '/caretakers/:id', access: ['admin'], summary: 'Care team member profile', response: 'StaffDetail', notes: 'documents: kind, file name, type, size, upload date only (no links).' },
  {
    method: 'GET', path: '/caretakers/:id/documents/:kind', access: ['admin'], summary: 'Signed URL to view an uploaded document', response: 'SignedUrl',
    notes: 'kind: id_document. Valid for 5 minutes at most. Logged in the audit trail. Unknown member, kind or missing file → NOT_FOUND.',
  },
  { method: 'POST', path: '/caretakers/:id/approve', access: ['admin'], summary: 'Approve a registration', response: '{ status: string }', notes: 'DOCUMENTS_MISSING when a self-registered applicant has no government ID file.' },
  { method: 'POST', path: '/caretakers/:id/reject', access: ['admin'], summary: 'Reject a registration', body: '{ reason: string }', response: '{ status: string }' },
  { method: 'PUT', path: '/caretakers/:id/deactivate', access: ['admin'], summary: 'Deactivate', response: '{ status: string }', notes: 'Revokes sessions; emits account:deactivated.' },
  { method: 'PUT', path: '/caretakers/:id/reactivate', access: ['admin'], summary: 'Reactivate', response: '{ status: string }' },
  { method: 'GET', path: '/caretakers/:id/login-location', access: ['admin'], summary: 'Caretaker sign-in location: locked place, distance to patients, latest 30 checks', response: 'CaretakerLoginLocation', notes: 'Caretakers only: any other account → NOT_FOUND.' },
  { method: 'POST', path: '/caretakers/:id/login-location/reset', access: ['admin'], summary: 'Clear the locked sign-in place and end the caretaker\'s sessions', body: '{ reason: string }', response: 'CaretakerLoginLocation', notes: 'They lock a new place at their next sign-in. Audited with the reason, never coordinates.' },
  { method: 'POST', path: '/caretakers/:id/login-location/allow-today', access: ['admin'], summary: 'Let the caretaker sign in from anywhere until midnight (India)', body: '{ reason: string }', response: 'CaretakerLoginLocation', notes: 'For hospital days or a broken GPS. Audited with the reason.' },
  { method: 'GET', path: '/caretakers/check-mobile', access: ['admin'], summary: 'Is this mobile free?', query: 'number', response: '{ available: boolean }' },
  { method: 'GET', path: '/staff/lookup', access: ['admin'], summary: 'Staff picker', query: 'role', response: 'Array<Ref & { role: StaffRole }>' },
  { method: 'GET', path: '/family-members', access: ['admin'], summary: 'Family accounts', query: 'FamilyListQuery', response: 'Paged<FamilyMember>' },
  { method: 'POST', path: '/family-members', access: ['admin'], summary: 'Add a family member (active at once)', body: 'FamilyCreateRequest', response: 'FamilyMember', notes: 'FAMILY_LIMIT_REACHED if the patient already has one.' },
  { method: 'GET', path: '/family-members/:id', access: ['admin'], summary: 'Family member for review', response: 'FamilyMemberDetail', notes: 'documents: kind, file name, type, size, upload date only (no links).' },
  {
    method: 'GET', path: '/family-members/:id/documents/:kind', access: ['admin'], summary: 'Signed URL to view an uploaded document', response: 'SignedUrl',
    notes: 'kind: id_document | relationship_proof. Valid for 5 minutes at most. Logged in the audit trail. Unknown member, kind or missing file → NOT_FOUND.',
  },
  { method: 'POST', path: '/family-members/:id/approve', access: ['admin'], summary: 'Approve an access request', response: '{ status: string }', notes: 'DOCUMENTS_MISSING when a self-registered applicant lacks the ID or relationship proof file.' },
  { method: 'POST', path: '/family-members/:id/reject', access: ['admin'], summary: 'Reject an access request', body: '{ reason: string }', response: '{ status: string }' },
  { method: 'PUT', path: '/family-members/:id/deactivate', access: ['admin'], summary: 'Deactivate', response: '{ status: string }', notes: 'Emits account:deactivated.' },
  { method: 'PUT', path: '/family-members/:id/reactivate', access: ['admin'], summary: 'Reactivate', response: '{ status: string }' },
  { method: 'DELETE', path: '/family-members/:id/unlink', access: ['admin'], summary: 'Remove access to the patient', response: 'void', notes: 'Emits family:access-revoked.' },
  { method: 'GET', path: '/family-members/check-mobile', access: ['admin'], summary: 'Is this mobile free?', query: 'number', response: '{ available: boolean }' },
  { method: 'GET', path: '/admin-users', access: ['super_admin'], summary: 'Admin accounts', response: 'Paged<AdminUser>' },
  { method: 'POST', path: '/admin-users', access: ['super_admin'], summary: 'Invite an admin', body: '{ fullName: string; mobile: string; email: string; role: \'admin\' | \'super_admin\' }', response: 'AdminUser' },

  /* ───────────── Care plans ───────────── */
  { method: 'GET', path: '/care-plans', access: ['admin'], summary: 'Care plans', query: `patientId, status, search, sort, ${PAGE}`, response: 'Paged<CarePlan>' },
  { method: 'POST', path: '/care-plans', access: ['admin'], summary: 'Create a care plan', body: 'CarePlanUpsertRequest', response: 'CarePlan' },
  { method: 'GET', path: '/care-plans/:id', access: ['admin'], summary: 'Care plan with tasks', response: 'CarePlan' },
  { method: 'PUT', path: '/care-plans/:id', access: ['admin'], summary: 'Edit a care plan', body: 'CarePlanUpsertRequest & { status?: CarePlan[\'status\'] }', response: 'CarePlan' },
  { method: 'POST', path: '/care-plans/:id/clone', access: ['admin'], summary: 'Copy a plan to another patient', body: '{ targetPatientId: string; name: string }', response: 'CarePlan' },

  /* ───────────── Visits ───────────── */
  {
    method: 'GET', path: '/visits', access: ['admin', 'staff', 'family'], summary: 'Visits',
    query: 'admin: from, to, status, caretakerId, search, limit · staff: StaffVisitQuery (scope today|week|past) · family: patientId, familyView, scope (upcoming|past) or from+to, sort, page, limit',
    response: { admin: 'Paged<Visit>', family: 'Paged<Visit>', staff: 'Paged<StaffVisit>' },
    notes: 'Staff see only their own visits; family only the linked patient, without internal notes or locations.',
  },
  { method: 'POST', path: '/visits', access: ['admin'], summary: 'Schedule a visit (optionally recurring)', body: 'VisitCreateRequest', response: '{ created: number; first: Visit }', notes: 'VISIT_OVERLAP if the staff member is busy. Emits visit:scheduled.' },
  { method: 'GET', path: '/visits/:id', access: ['staff'], summary: 'Visit with patient, tasks and doctor', response: 'StaffVisitDetail' },
  { method: 'PUT', path: '/visits/:id/cancel', access: ['admin'], summary: 'Cancel a visit', body: '{ reason: string }', response: '{ status: string }', notes: 'Emits visit:cancelled.' },
  { method: 'POST', path: '/visits/:id/check-in', access: ['staff'], summary: 'Start the visit', body: 'CheckInRequest', response: 'CheckInResponse', idempotent: true, notes: 'withinRadius uses settings.system.checkInRadiusMeters. Emits visit:status-changed.' },
  { method: 'POST', path: '/visits/:id/check-out', access: ['staff'], summary: 'End the visit', body: 'CheckInRequest', response: 'CheckInResponse', idempotent: true },
  { method: 'GET', path: '/visits/calendar', access: ['family'], summary: 'Month view: visit count per day', query: 'patientId, month, year', response: 'VisitCalendarDay[]' },
  { method: 'GET', path: '/visits/check-overlap', access: ['admin'], summary: 'Would this slot clash?', query: 'caretakerId, date, startTime, endTime', response: 'VisitConflict' },
  { method: 'GET', path: '/visits/live', access: ['admin'], summary: 'Visits in progress now', response: 'Visit[]' },

  /* ───────────── Care updates and approvals ───────────── */
  {
    method: 'GET', path: '/care-updates', access: ['admin', 'family'], summary: 'Care updates',
    query: `patientId, status (pending_approval|approved|rejected|all), kind (visit|task), sort, startDate, endDate, category (comma-separated TASK_CATEGORIES), ${PAGE}`, response: 'Paged<CareUpdate>',
    notes: 'Family: status is forced to approved whatever is sent.',
  },
  { method: 'POST', path: '/care-updates', access: ['staff'], summary: 'Submit a visit report for approval', body: 'CareUpdateSubmitRequest', response: 'StaffCareUpdate', idempotent: true, notes: 'One live visit report per visit (task updates do not count). Tasks already sent and pending or approved count as done. Ends an in-progress visit. Emits care-update:submitted to admins.' },
  { method: 'POST', path: '/care-updates/task', access: ['staff'], summary: 'Send one care plan task for approval while the visit runs', body: 'CareUpdateTaskSubmitRequest', response: 'StaffCareUpdate', idempotent: true, notes: 'Own in-progress or completed visit (404 / CONFLICT / VISIT_CLOSED otherwise). Does not end the visit. One update per task per visit: CONFLICT with details { careUpdateId, status }. 0–3 photos. ADR 0017.' },
  { method: 'PUT', path: '/care-updates/:id/task', access: ['staff'], summary: 'Fix and send again a rejected task update', body: 'CareUpdateTaskResubmitRequest', response: 'StaffCareUpdate', idempotent: true, notes: 'Only when rejected (also after a withdraw, which it clears). Earlier photos stay, 3 in total. VERSION_CONFLICT as for PUT /care-updates/:id.' },
  { method: 'POST', path: '/care-updates/:id/withdraw', access: ['staff'], summary: 'Withdraw a rejected task update ("I did not do this task")', response: 'StaffCareUpdate', notes: 'Own rejected task update only (ALREADY_PROCESSED otherwise). Leaves "needs changes".' },
  {
    method: 'GET', path: '/care-updates/:id', access: ['admin', 'staff', 'family'], summary: 'One care update',
    response: { admin: 'CareUpdateDetail', family: 'CareUpdate', staff: 'StaffCareUpdate' },
    notes: 'Family: 404 unless approved and for the linked patient. Staff: own updates only.',
  },
  { method: 'PUT', path: '/care-updates/:id', access: ['staff'], summary: 'Fix and resubmit a rejected update', body: 'CareUpdateResubmitRequest', response: 'StaffCareUpdate', idempotent: true, notes: 'Only when rejected, visit reports only (a task update → CONFLICT; use PUT /care-updates/:id/task). VERSION_CONFLICT if clientUpdatedAt is stale.' },
  { method: 'POST', path: '/care-updates/:id/approve', access: ['admin'], summary: 'Approve: publish to family', response: 'CareUpdate', idempotent: true, notes: 'ALREADY_PROCESSED unless pending. Emits care-update:approved to the patient room.' },
  { method: 'POST', path: '/care-updates/:id/reject', access: ['admin'], summary: 'Reject with a reason', body: 'RejectRequest', response: 'CareUpdate', idempotent: true, notes: 'Emits care-update:rejected to the caretaker.' },
  { method: 'GET', path: '/care-updates/:id/history', access: ['admin'], summary: 'Submissions and decisions for this update', response: 'CareUpdateHistoryEntry[]' },
  { method: 'GET', path: '/care-updates/counts', access: ['admin'], summary: 'Counts per status', response: 'Record<\'all\' | \'pending_approval\' | \'approved\' | \'rejected\', number>' },
  { method: 'GET', path: '/care-updates/mine', access: ['staff'], summary: 'My submitted updates', query: `status, kind (visit|task), ${PAGE}`, response: 'Paged<StaffCareUpdate>' },
  { method: 'GET', path: '/care-updates/mine/counts', access: ['staff'], summary: 'My counts per status', response: 'Record<\'all\' | \'pending_approval\' | \'approved\' | \'rejected\', number>' },

  /* ───────────── Doctors: prescriptions, visit records, medical records ───────────── */
  {
    method: 'GET', path: '/prescriptions', access: ['admin', 'family'], summary: 'Prescriptions',
    query: `patientId, status, search, sort, startDate, endDate, ${PAGE}`, response: 'Paged<Prescription>', notes: 'Family: approved only.',
  },
  {
    method: 'POST', path: '/prescriptions', access: ['admin', 'doctor'], summary: 'Upload a prescription',
    body: 'PrescriptionCreateRequest', response: { admin: 'Prescription', staff: 'StaffPrescription' }, idempotent: true,
    notes: 'fileId from POST /uploads (context prescription). Admin uploads and trusted prescribers publish at once; others wait for approval.',
  },
  { method: 'PUT', path: '/prescriptions/:id', access: ['doctor'], summary: 'Fix and resubmit a rejected prescription', body: 'PrescriptionCreateRequest', response: 'StaffPrescription', idempotent: true },
  { method: 'POST', path: '/prescriptions/:id/approve', access: ['admin'], summary: 'Approve a prescription', response: 'Prescription', notes: 'Emits prescription:approved.' },
  { method: 'POST', path: '/prescriptions/:id/reject', access: ['admin'], summary: 'Reject a prescription', body: '{ reason: string }', response: 'Prescription' },
  { method: 'GET', path: '/prescriptions/:id/download', access: ['admin', 'family'], summary: 'Signed URL for the file', response: 'SignedUrl', notes: 'Logged in the audit trail.' },
  { method: 'GET', path: '/prescriptions/mine', access: ['doctor'], summary: 'My uploads', query: `status, ${PAGE}`, response: 'Paged<StaffPrescription>' },
  { method: 'POST', path: '/doctor-visits', access: ['doctor'], summary: 'Record a doctor visit', body: 'DoctorVisitRequest', response: 'DoctorVisitRecord', idempotent: true },
  {
    method: 'GET', path: '/medical-records', access: ['admin', 'family'], summary: 'Medical records of a patient (family: their linked patient)',
    query: `patientId, familyView, type, search, startDate, endDate, ${PAGE}`, response: 'Paged<MedicalRecord>', notes: 'Archived records are never listed. Admin: patientId required.',
  },
  {
    method: 'POST', path: '/medical-records', access: ['admin'], summary: 'Upload a medical record (published to the family at once)',
    body: 'MedicalRecordCreateRequest', response: 'MedicalRecord', idempotent: true,
    notes: 'fileId from POST /uploads (context medical_record). Emits record:published to the family room.',
  },
  { method: 'GET', path: '/medical-records/:id/download', access: ['admin', 'family'], summary: 'Signed URL for the file', response: 'SignedUrl', notes: 'Logged in the audit trail.' },

  /* ───────────── Alerts ───────────── */
  { method: 'GET', path: '/alerts', access: ['admin'], summary: 'Concerns and emergencies', query: 'AlertListQuery', response: 'Paged<Alert>' },
  { method: 'GET', path: '/alerts/:id', access: ['staff'], summary: 'An emergency I reported or was told about', response: 'StaffAlertDetail' },
  { method: 'GET', path: '/alerts/:id/assignees', access: ['admin'], summary: 'Who this alert can be assigned to', response: 'AlertAssignee[]', notes: 'Active admins, then doctors and nurses currently assigned to the alert\'s patient.' },
  { method: 'PUT', path: '/alerts/:id/assign', access: ['admin'], summary: 'Assign to a staff member', body: '{ assignedTo: string; note?: string }', response: 'Alert', notes: 'assignedTo must be one of GET /alerts/:id/assignees. Emits alert:status-changed.' },
  { method: 'PUT', path: '/alerts/:id/status', access: ['admin'], summary: 'Move to in progress / resolved / closed', body: '{ status: Alert[\'status\']; resolutionNotes?: string }', response: 'Alert', notes: 'resolutionNotes required for resolved.' },
  { method: 'POST', path: '/alerts/emergency', access: ['staff'], summary: 'Report an emergency', body: 'EmergencyReportRequest', response: 'EmergencyReportResponse', idempotent: true, notes: 'Emits alert:new to admins and pushes to the patient\'s doctor.' },

  /* ───────────── Messages ───────────── */
  { method: 'GET', path: '/conversations', access: ['any'], summary: 'My conversations', query: `search, ${PAGE}`, response: 'Paged<Conversation>', notes: 'Most recent first.' },
  { method: 'POST', path: '/conversations', access: ['family'], summary: 'Start (or reopen) a conversation with a care team member or admin', body: 'StartConversationRequest', response: 'Conversation', notes: 'Returns the existing one if there is one.' },
  {
    method: 'GET', path: '/conversations/:id/messages', access: ['any'], summary: 'Messages, newest first',
    query: PAGE, response: 'Paged<Message>', notes: 'Page 1 = most recent. Participants only.',
  },
  { method: 'POST', path: '/conversations/:id/messages', access: ['any'], summary: 'Send a message', body: 'SendMessageRequest', response: 'Message', idempotent: true, notes: 'Emits message:new to the conversation room.' },
  { method: 'PUT', path: '/conversations/:id/read', access: ['any'], summary: 'Mark the conversation read', response: 'void', notes: 'Emits message:read.' },

  /* ───────────── Notifications ───────────── */
  { method: 'GET', path: '/notifications', access: ['any'], summary: 'My notifications', query: `category, read, sort, ${PAGE}`, response: 'Paged<Notification>', notes: 'category filters by NOTIFICATION_CATEGORY[type].' },
  { method: 'GET', path: '/notifications/unread-count', access: ['any'], summary: 'Badge count', response: '{ count: number }' },
  { method: 'PUT', path: '/notifications/:id/read', access: ['any'], summary: 'Mark one read', response: 'void' },
  { method: 'PUT', path: '/notifications/mark-all-read', access: ['any'], summary: 'Mark all read', response: 'void' },

  /* ───────────── Reports, settings, audit ───────────── */
  { method: 'GET', path: '/reports/:type', access: ['admin'], summary: 'Admin report (type from REPORT_TYPES)', query: 'ReportQuery', response: 'ReportResult' },
  { method: 'GET', path: '/reports', access: ['family'], summary: 'Patient summary for the family', query: 'patientId, type=patient_summary, startDate, endDate', response: 'FamilyReport', notes: 'A different route from /reports/:type.' },
  { method: 'GET', path: '/reports/export', access: ['admin', 'family'], summary: 'CSV download', query: 'type, format=csv, plus the report\'s own filters', response: 'file', notes: 'text/csv with Content-Disposition. Family: patient_summary for the linked patient only.' },
  { method: 'GET', path: '/settings/system', access: ['super_admin'], summary: 'System settings', response: 'SystemSettings' },
  { method: 'PUT', path: '/settings/system', access: ['super_admin'], summary: 'Save system settings', body: 'SystemSettings', response: 'SystemSettings' },
  { method: 'GET', path: '/audit-logs', access: ['super_admin'], summary: 'Audit trail', query: `search, ${PAGE}`, response: 'Paged<AuditLog>' },

  /* ───────────── Files ───────────── */
  {
    method: 'POST', path: '/uploads', access: ['public', 'any'], summary: 'Upload a file (multipart: file, context)', body: 'multipart: file + context (UploadContext)', response: 'UploadedFile',
    notes: 'JPEG/PNG/PDF only, checked from the bytes. 5 MB photos, 10 MB documents. Without sign-in only the registration files: id_document, relationship_proof and profile_photo (min 200 × 200), 10 per hour per IP.',
  },
];
