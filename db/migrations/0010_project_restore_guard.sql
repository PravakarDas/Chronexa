-- Project restore guard, re-applied (Project Management review L2).
-- Custom, additive migration. Migrations 0000-0009 and their journal entries
-- are unchanged; meta/0010_snapshot.json stays exactly as generated (triggers
-- are not part of the Drizzle snapshot).
--
-- Why this exists: the development database recorded 0008 while its file was
-- still the empty Drizzle placeholder (a different hash from the final 0008
-- file), so chronexa_project_restore_guard() and the project_restore_guard
-- trigger were never created there. Drizzle never re-runs a recorded
-- migration, and an applied migration must not be edited, so the guard is
-- delivered again here.
--
-- Idempotent on purpose. A database migrated from scratch (chronexa_test,
-- any new server) runs the final 0008 first and already has both objects;
-- a database that recorded the placeholder 0008 has neither. Both end in the
-- same state: the function is (re)created with the 0008 body, and the trigger
-- is dropped if present and created again. No rows are read or changed; the
-- only lock is the brief one DROP/CREATE TRIGGER takes on "project".
--
-- The rule (unchanged from 0008): 0007 makes an archived project read-only
-- until an UPDATE clears archived_at, but that restoring UPDATE could also
-- change other columns in the same statement. A restore now only restores:
-- it clears archived_at and archived_by, adds exactly one to version and
-- records updated_by / updated_at. Any other change needs a later statement,
-- which the usual rules then check. BEFORE triggers run in name order
-- (project_guard, project_owner_guard, project_restore_guard,
-- project_task_guard), so project_guard still refuses a restore under an
-- archived client first.
CREATE OR REPLACE FUNCTION "chronexa_project_restore_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bookkeeping constant text[] := ARRAY['archived_at', 'archived_by', 'version', 'updated_by', 'updated_at'];
BEGIN
  IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL THEN
    IF NEW.archived_by IS NOT NULL
       OR NEW.version IS DISTINCT FROM OLD.version + 1
       OR (to_jsonb(NEW) - bookkeeping) IS DISTINCT FROM (to_jsonb(OLD) - bookkeeping) THEN
      RAISE EXCEPTION 'A project restore can only clear the archive and record the update; change other fields after restoring'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "project_restore_guard" ON "project";
--> statement-breakpoint
CREATE TRIGGER "project_restore_guard"
  BEFORE UPDATE ON "project"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_restore_guard"();
