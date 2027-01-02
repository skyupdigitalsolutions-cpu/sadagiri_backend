-- prisma/sql/roles.sql: run by the platform team once per environment, then again after every
-- "prisma migrate deploy" (idempotent). Passwords never live here: the container sets fc_app's from FC_APP_PASSWORD
-- (src/tools/set-app-role-password.ts); otherwise set them by hand (docs/deploy.md §2).
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fc_app') THEN CREATE ROLE fc_app LOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fc_readonly') THEN CREATE ROLE fc_readonly LOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA public TO fc_app, fc_readonly;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fc_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO fc_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO fc_readonly;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM fc_app;
REVOKE ALL ON _prisma_migrations FROM fc_app, fc_readonly;
GRANT EXECUTE ON FUNCTION purge_audit_logs(interval, int) TO fc_app;
-- Reporting users never see sign-in secrets or replayed responses
REVOKE SELECT ON sessions, device_tokens, idempotency_keys FROM fc_readonly;
-- Caretaker sign-in locations (ADR 0016): the app locks, resets (UPDATE) and never deletes a place; the check
-- history is append-only except the 90-day cleanup. Coordinates are for admins in the app, not for reporting.
REVOKE DELETE, TRUNCATE ON caretaker_login_locations FROM fc_app;
REVOKE UPDATE, TRUNCATE ON login_location_checks FROM fc_app;
REVOKE SELECT ON caretaker_login_locations, login_location_checks FROM fc_readonly;
