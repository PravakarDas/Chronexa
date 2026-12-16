-- Project Management hardening (review finding L2, 2026-12-16). Custom,
-- additive migration: migration 0007 and its "project_guard" trigger are
-- unchanged. meta/0008_snapshot.json and the journal stay exactly as
-- generated (triggers are not part of the Drizzle snapshot).
--
-- 0007 makes an archived project read-only until an UPDATE clears
-- archived_at, but that restoring UPDATE could also change other columns in
-- the same statement. A restore now only restores: it clears archived_at and
-- archived_by, adds exactly one to version and records updated_by /
-- updated_at. Any other change needs a later statement, which the usual
-- rules then check. BEFORE triggers run in name order, so "project_guard"
-- still refuses a restore under an archived client first.
CREATE FUNCTION "chronexa_project_restore_guard"() RETURNS trigger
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
CREATE TRIGGER "project_restore_guard"
  BEFORE UPDATE ON "project"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_restore_guard"();
