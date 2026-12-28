# 0008: Patients, care team and family accounts, admin users, transactional outbox

Status: accepted · 2026-12-24

## Context

Third backend slice: the admin screens that create and manage people (patients, care team, family members, admins), the account lifecycle (approve, reject, deactivate, reactivate, unlink), and the first realtime events. Two fixes to the registration slice came first.

## Decisions

**Staff photo at sign-up.** `profile_photo` joins `id_document` and `relationship_proof` as an upload allowed without sign-in (same 10/hour/IP limit, 5 MB, ≥ 200 × 200). The spec lists "photo (optional)" in staff registration and care-mobile uploads it before the account exists.

**Rejected accounts don't hold identifiers.** A rejected account's mobile, email, government ID and registration number can be used again. `accounts/identity.ts` finds every account holding any of them. A live (non-rejected) holder → the usual `DUPLICATE_*` error with the form's field key. Otherwise the first rejected holder (preferring the mobile match) is **reused**: its row is reset (new details, `pending_approval` for self-registration or `active` for admin-created, `createdAt` = now, version + 1, old sessions revoked, old notifications and device tokens removed) with a compare-and-set on `account_status = 'rejected'` (a lost race → `CONFLICT`). Other rejected holders have the shared identifier cleared. Audit rows are kept, so the history of the old application stays with the same user id; the new audit row carries `reusedRejectedAccount: true`. Availability checks ignore rejected accounts.

**Patients.** `patientCode` comes from the database sequence. Same name + date of birth → `DUPLICATE_PATIENT` (`details.match`). The patient's contact number must not be used by another patient (application check; no unique index yet). Updates need the `version` the form was loaded with: `PatientDetail` now carries `version` and `PatientUpsertRequest` accepts it (contract change; admin-web and its mocks updated). A stale version → 409 `VERSION_CONFLICT` (`details.currentVersion`). The update is a compare-and-set on the version, and the audit row stores only the changed fields. `GET /patients/:id` returns `PatientDetail` to admins and `StaffPatientProfile` to staff with a **current** assignment (otherwise 404). Family see their linked patient's care team; deactivated staff are left out.

**Care team and family accounts created by an admin** are active at once. Files are uploaded by the admin first, so the admin owns them until the create claims them for the new account. "Generate a password" creates 12 random characters (upper, lower, digit, symbol) and sends them in a welcome SMS (MSG91 flow `MSG91_WELCOME_TEMPLATE_ID`; written to the API log in development). An admin-set password is used as given. A family member created without "generate" gets an unusable random password and signs in after "Forgot password". One pending/active family member per patient → `FAMILY_LIMIT_REACHED`, from a pre-check and from the partial unique index if two admins race.

**Lifecycle** (`accounts/account-lifecycle.ts`, shared by `/caretakers` and `/family-members`). Each command loads the account by id **and kind** (a family id through `/caretakers` → 404), checks the current state, and writes with a compare-and-set on that state:
- approve / reject: only `pending_approval`, otherwise 409 `ALREADY_PROCESSED` with `details.status`. Approving a family member also activates the pending link; reject stores the reason on the user and the link. Each one notifies the person.
- deactivate: from active or locked. Doing it again returns the same answer and writes nothing. From pending or rejected → `CONFLICT`. It ends every session and emits `account:deactivated` and then disconnects. After the commit, the revoked sessions are marked in the revocation store, so access tokens stop working at once with `ACCOUNT_DEACTIVATED`.
- reactivate: deactivated → active (sign-in attempts reset). Already active → same answer. Otherwise `CONFLICT`.
- unlink: the link becomes `removed`, sessions end with `ACCESS_REVOKED`, `family:access-revoked` + disconnect, `access_removed` notification. A family account without an active link cannot sign in or refresh (`ACCESS_REVOKED`) and is no longer listed.

Every create, approve, reject, deactivate, reactivate and unlink writes an audit row in the same transaction.

**Transactional outbox.** Changes call `addEvent(tx, event, { to: rooms, data, then? })`, which writes an `outbox_events` row in the caller's transaction; notifications are written the same way (`notify()` = notification row + `notification:new` event). After the commit the service asks for a publish (`outbox.publish` job: BullMQ with Redis, in-process without). A 5-second sweep catches anything missed (crash, failed emit). The publisher claims up to 100 rows with `FOR UPDATE SKIP LOCKED`, so several API processes never send the same event. It emits each row to its rooms with `eventId` (and `at`, except for `notification:new`/`message:new`, whose payload is the object itself), then marks the rows published. A failed emit is retried up to 10 times. `then: 'disconnect'` closes the room's sockets 500 ms after the emit, so the client sees the event before the socket closes. The gateway's revocation listener is a 3-second backstop for deactivation and access removal (immediate for other revocations). On connect, sockets join their patient rooms from the database: family → the active link, staff → current assignments.

**Contract gaps noted, not invented.** The contract has no endpoint that assigns staff to a patient. Assignment will come from scheduling (`POST /visits`), so until then assignments are inserted directly for testing. There is no "must change password on first sign-in" flag in the contract, and approve has no body, so the trusted-prescriber flag cannot be set at approval.

**Web apps: one refresh at a time.** `refreshSession()` in admin-web and family-web is single-flight. React's development double effect sent two refreshes with the same rotating token, and the losing "already used" 401 signed the user out on every reload.
