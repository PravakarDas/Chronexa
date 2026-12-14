-- RBAC hardening. Additive: no table, column or row is changed or removed.
--
-- 1. Block TRUNCATE on the access-control tables. Row-level triggers do not
--    fire on TRUNCATE, so before this migration TRUNCATE could empty the
--    audit log or remove the protected account.
-- 2. The employee guard now locks the role row (FOR SHARE) before checking
--    that it is active and not archived. Without the lock, a role could be
--    deactivated or archived while an employee was being assigned to it,
--    leaving that employee on an inactive role.
--
-- Limits: a PostgreSQL superuser or the owner of these tables can still
-- disable triggers (ALTER TABLE ... DISABLE TRIGGER, session_replication_role).
-- The application must therefore connect as a separate runtime role that is
-- neither; see docs/DATABASE.md.
CREATE FUNCTION "chronexa_block_truncate"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% cannot be truncated', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "audit_log_no_truncate"
  BEFORE TRUNCATE ON "audit_log"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "employee_no_truncate"
  BEFORE TRUNCATE ON "employee"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "role_no_truncate"
  BEFORE TRUNCATE ON "role"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "role_permission_no_truncate"
  BEFORE TRUNCATE ON "role_permission"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
-- Same rules as in 0001; the only change is FOR SHARE on the role lookup.
-- FOR SHARE conflicts with the row lock taken by UPDATE on that role, so an
-- assignment waits for a concurrent deactivation or archive to finish and
-- then re-reads the committed role. In the other order, the role update
-- waits for the assignment to commit, and the role guard then sees the new
-- member and rejects the change.
CREATE OR REPLACE FUNCTION "chronexa_employee_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_protected THEN
      RAISE EXCEPTION 'The protected account cannot be removed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.is_protected THEN
    IF NOT NEW.is_protected OR NEW.status <> OLD.status
       OR NEW.role_id <> OLD.role_id OR NEW.user_id <> OLD.user_id THEN
      RAISE EXCEPTION 'The protected account cannot be reassigned or deactivated'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.is_protected AND NOT OLD.is_protected THEN
    RAISE EXCEPTION 'An existing employee cannot become the protected account'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT r2.is_protected, r2.is_active, r2.archived_at
    INTO r FROM "role" r2 WHERE r2.id = NEW.role_id
    FOR SHARE;

  IF r.is_protected AND NOT NEW.is_protected THEN
    RAISE EXCEPTION 'Only the protected account may hold the protected role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.is_protected AND NOT r.is_protected THEN
    RAISE EXCEPTION 'The protected account must hold the protected role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'INSERT' OR NEW.role_id <> OLD.role_id THEN
    IF NOT r.is_active OR r.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'Role % is not assignable (inactive or archived)', NEW.role_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
