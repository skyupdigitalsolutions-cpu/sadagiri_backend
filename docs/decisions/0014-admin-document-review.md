# ADR 0014: Admin review of registration documents

Status: accepted · 2026-12-30

Self-registered family members and care team members upload documents at sign-up: a family member uploads a
government ID and a proof of relationship; a caretaker, nurse or doctor uploads a government ID. Before this
change an admin could approve them from the lists without ever seeing those files. Now admins must review
them before approving. Police verification is not part of the flow.

## API (contracts first)

- `GET /family-members/:id` (admin) returns `FamilyMemberDetail`. It and `GET /caretakers/:id` now include
  `selfRegistered` and `documents: AccountDocument[]`, one entry per required kind with the file name, type,
  size and upload date, or `file: null` when nothing was uploaded. **Never a link.**
- `GET /family-members/:id/documents/:kind` (`id_document` | `relationship_proof`) and
  `GET /caretakers/:id/documents/:kind` (`id_document`), admin and super admin only, return a `SignedUrl`.
  - The link is created only on that request, for **at most 5 minutes**. `exact: true` turns off the
    minute-rounding the storage drivers use for cache-friendly URLs, which could otherwise add up to a minute.
  - Each open writes an audit row in the same request: `download` · `user` · the person's id and name ·
    `changes: { document, uploadId, subjectRole, role }`. The link, token, storage key and ID number are never
    logged. The existing `AuditAction`/`AuditResource` values cover this, so no migration is needed.
  - These cases all return 404: a wrong id; a person of the other kind (a family member through `/caretakers`,
    or the reverse); an unknown kind; no file; a file whose `uploads.owner_id` or `context` doesn't match the
    person (someone else's file). Other roles get the normal 403, and signed-out requests get 401.
- **Approve gate**: `POST /family-members/:id/approve` and `POST /caretakers/:id/approve` refuse with
  `409 DOCUMENTS_MISSING` (`details.missing: kind[]`) when a self-registered person (`users.created_by_id IS
  NULL`) lacks a required file. Accounts created by an admin are approved as before, and their documents are
  listed as not required. The check runs inside the approval transaction (`accountDocuments.assertComplete`).
- The government ID number stays masked: only the type and last 4 characters are shown.

## Admin web

- One "Review" button replaces the direct Approve/Reject for pending people everywhere: the Families and
  Caretakers tables, three-dot menus, mobile cards and the caretaker profile. Nothing else calls the approve
  or reject endpoints. The Approvals page (care updates) is unchanged.
- The review panel (`features/review/account-review.tsx`) is a 720 px side sheet on desktop and full screen on
  phones. It shows:
  - the person's details;
  - one card per document with View, or "Not uploaded" in red;
  - an "I have checked the details and documents" tick box;
  - Approve, enabled only when the box is ticked and no required file is missing;
  - Reject, with a required reason that the person sees.
  For people who aren't pending (for example from the Families file icon) the panel is view-only. The
  caretaker profile has a Documents section with the same cards.
- The viewer (`document-viewer.tsx`) asks for a fresh link on every View, so an expired link simply refetches.
  - Images show large, with zoom and rotate (buttons or keys).
  - PDFs are read into memory and shown in an iframe from a blob URL, because the API serves them as
    attachments. If the storage refuses a cross-origin read, the viewer offers "Open in new tab" with the
    signed link instead.
  - Blob URLs are revoked when the viewer closes. Nothing is kept in browser storage, and the panel's query
    data is the normal in-memory React Query cache.
- Demo mocks (`apps/admin-web/src/mocks/documents.ts`) give every pending person placeholder files marked
  "SAMPLE - NOT A REAL DOCUMENT": SVG images and small generated PDFs, with no real names, photos, ID numbers
  or card designs. One pending family member has no relationship proof, so Approve is blocked. The demo CSP
  already allowed what the viewer needs (`img-src data:`, `connect-src data:` only in mock builds,
  `frame-src blob:`). Mocks load only when `VITE_USE_MOCKS=true`, so production bundles don't contain them.

## Not done here (by request)

- Uploading a doctor's registration certificate ("Part B").
- Asking for documents in the admin's own "add family member / add care team member" forms.
- Marking a doctor as a trusted prescriber during approval.
