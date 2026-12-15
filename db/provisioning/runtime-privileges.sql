-- Runtime privileges for the application role (production and staging).
--
-- Run as the migration owner (chronexa_owner) after every migration:
--   psql "$DATABASE_MIGRATION_URL" -v ON_ERROR_STOP=1 -f db/provisioning/runtime-privileges.sql
-- It is idempotent: it first revokes everything, then grants only what the
-- application uses. It contains no passwords and never runs automatically.
-- Not needed for local development, where one role owns everything.
--
-- The runtime role (chronexa_app) must not be a superuser and must not own
-- any table, so it cannot disable triggers, change session_replication_role,
-- truncate, alter tables or bypass the integrity rules. See docs/DATABASE.md.
--
-- New module tables get no access until they are added here (fail closed).

GRANT USAGE ON SCHEMA public TO chronexa_app;
REVOKE CREATE ON SCHEMA public FROM chronexa_app;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM chronexa_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM chronexa_app;
REVOKE ALL ON SCHEMA drizzle FROM chronexa_app;

-- Better Auth: sign-in creates and deletes sessions and verification rows.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "user", "account", "session", "verification" TO chronexa_app;
-- Better Auth rate-limit counters (0003): rows are created, incremented and
-- pruned by the application. Holds only "<ip>|<path>" keys and counters.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "rate_limit" TO chronexa_app;

-- Roles are archived, never deleted.
GRANT SELECT, INSERT, UPDATE ON TABLE "role" TO chronexa_app;
-- Permission sets are replaced row by row when a role is saved.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "role_permission" TO chronexa_app;
-- Employees are reassigned or deactivated, never deleted.
GRANT SELECT, INSERT, UPDATE ON TABLE "employee" TO chronexa_app;
-- Staff invitations: consumed or revoked, never deleted (migration 0004).
GRANT SELECT, INSERT, UPDATE ON TABLE "employee_invitation" TO chronexa_app;
GRANT SELECT, INSERT, UPDATE ON TABLE "module_setting" TO chronexa_app;
-- Append-only: no UPDATE or DELETE, in addition to the triggers.
GRANT SELECT, INSERT ON TABLE "audit_log" TO chronexa_app;
