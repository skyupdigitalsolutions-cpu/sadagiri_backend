-- POST /doctor-visits writes an audit row about the doctor visit record itself (ADR 0011).
ALTER TYPE "AuditResource" ADD VALUE IF NOT EXISTS 'doctor_visit';
