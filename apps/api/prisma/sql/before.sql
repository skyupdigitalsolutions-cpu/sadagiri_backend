-- Put at the TOP of the first migration (before the CREATE TABLE statements Prisma generates).
CREATE EXTENSION IF NOT EXISTS pg_trgm;     -- fast ILIKE name search
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- uuid equality inside the visit-overlap exclusion constraint
CREATE SEQUENCE IF NOT EXISTS patient_code_seq START 1001;   -- patients.patient_code default: 'P-' || nextval
CREATE SEQUENCE IF NOT EXISTS alert_reference_seq START 1;   -- alerts.reference: EM-YYMM-0001 / CN-YYMM-0001 (formatted by the API)
