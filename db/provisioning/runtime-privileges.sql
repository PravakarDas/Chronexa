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

-- Client management (migration 0005). Clients and contacts are deactivated
-- or archived, never deleted. Reference items are archived, never deleted.
GRANT SELECT, INSERT, UPDATE ON TABLE "client", "client_contact", "reference_item" TO chronexa_app;
-- Countries are preloaded by the migration; the application only reads them
-- and switches them on or off.
GRANT SELECT, UPDATE ON TABLE "country" TO chronexa_app;
-- Client codes: chronexa_next_client_code() calls nextval() with the
-- caller's privileges. USAGE allows nextval/currval only (not setval).
GRANT USAGE ON SEQUENCE "client_code_seq" TO chronexa_app;

-- Project Management (migration 0007). Projects, statuses, assignments,
-- pricing and links are closed, deactivated, archived or soft-removed, never
-- deleted (guard triggers as well).
GRANT SELECT, INSERT, UPDATE ON TABLE "project", "project_status", "project_assignment", "project_pricing", "project_link" TO chronexa_app;
-- Zoho application selections are associations only: removing one deletes
-- the association row (the reference item stays). The only DELETE grant on
-- business data.
GRANT SELECT, INSERT, DELETE ON TABLE "project_zoho_application" TO chronexa_app;
-- Status history is written only by a SECURITY DEFINER trigger; the runtime
-- role can read it but not insert, update or delete rows.
GRANT SELECT ON TABLE "project_status_change" TO chronexa_app;
-- Project codes: nextval only (no setval).
GRANT USAGE ON SEQUENCE "project_code_seq" TO chronexa_app;

-- Task & Milestone Management (migration 0009). Task statuses, milestones,
-- tasks and task assignments are closed, deactivated, cancelled or removed,
-- never deleted (guard triggers as well).
GRANT SELECT, INSERT, UPDATE ON TABLE "task_status", "milestone", "task", "task_assignment" TO chronexa_app;
-- Dependencies are associations: removing one deletes its row.
GRANT SELECT, INSERT, DELETE ON TABLE "task_dependency" TO chronexa_app;
-- Status history is written only by a SECURITY DEFINER trigger; the runtime
-- role can read it but not insert, update or delete rows.
GRANT SELECT ON TABLE "task_status_change" TO chronexa_app;
-- Task codes: nextval only (no setval).
GRANT USAGE ON SEQUENCE "task_code_seq" TO chronexa_app;

-- Task comments (migration 0011): removed by recording removed_at/by, never
-- deleted (guard trigger as well).
GRANT SELECT, INSERT, UPDATE ON TABLE "task_comment" TO chronexa_app;

-- Timesheets & Time Tracking (migration 0013). Time entries are voided
-- (and replaced when moved), sessions superseded, planned hours and billing
-- defaults updated: nothing is ever deleted (guard triggers as well). No
-- DELETE or TRUNCATE grant.
GRANT SELECT, INSERT, UPDATE ON TABLE "time_entry", "time_entry_session", "time_budget", "project_time_setting" TO chronexa_app;

-- Finance & Payment Management (migration 0014). Ledger rows, fee rules,
-- rate periods and salary periods are only inserted and voided or
-- deactivated (guard triggers refuse every other change); settings, task
-- prices and active currencies are updated with a version; cost snapshots
-- are only superseded; recalculation records are insert-only. Nothing is
-- ever deleted. No DELETE or TRUNCATE grant.
GRANT SELECT, INSERT, UPDATE ON TABLE "finance_currency", "project_finance", "project_rate_period", "task_price", "finance_fee_rule", "finance_transaction", "employee_cost_rate", "time_entry_cost" TO chronexa_app;
GRANT SELECT, INSERT ON TABLE "finance_cost_recalculation" TO chronexa_app;

-- Zoho tags and commissions (migration 0015). Commissions and their shares
-- are insert-only; rates are inserted and voided; status history is written
-- only by a SECURITY DEFINER trigger. Nothing is deleted except the
-- selection of a developer on a tag (an association).
GRANT SELECT, INSERT, UPDATE ON TABLE "tag", "tag_commission_rule" TO chronexa_app;
GRANT SELECT, INSERT, DELETE ON TABLE "tag_developer" TO chronexa_app;
GRANT SELECT, INSERT ON TABLE "tag_commission", "tag_commission_share" TO chronexa_app;
GRANT SELECT ON TABLE "tag_status_change" TO chronexa_app;

-- Client portal (migration 0016). Identities and access records are
-- deactivated or removed by status, never deleted (guard triggers as well).
GRANT SELECT, INSERT, UPDATE ON TABLE "portal_identity", "portal_access" TO chronexa_app;
-- Tokens, sessions and counters are deleted once expired.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "portal_login_token", "portal_session", "portal_rate_limit" TO chronexa_app;
