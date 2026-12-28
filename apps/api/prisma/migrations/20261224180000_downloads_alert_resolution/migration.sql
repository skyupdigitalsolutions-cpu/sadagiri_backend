-- Prescriptions, medical records and alerts slice (ADR 0011).

-- Every prescription / medical record download is recorded in the audit trail.
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'download';

-- A resolved (and later closed) alert always says how it was resolved; the API checks it first.
ALTER TABLE "alerts"
  ADD CONSTRAINT alerts_resolution_notes CHECK (status NOT IN ('resolved', 'closed') OR resolution_notes IS NOT NULL);
