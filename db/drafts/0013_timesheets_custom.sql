-- DRAFT — NOT A MIGRATION. Drizzle never reads this folder.
--
-- Custom SQL for migration 0013 (Timesheets & Time Tracking). After the
-- user generates 0013 with `pnpm db:generate --name timesheets`, this text
-- is appended (by Claude, on request) below the generated statements of
-- db/migrations/0013_timesheets.sql, each statement followed by
-- `--> statement-breakpoint`, exactly like the custom SQL of 0007, 0009 and
-- 0011. The journal and snapshot are produced by drizzle-kit only; they are
-- never written by hand. Do not apply 0013 before 0011 and 0012 are
-- verified and applied.
--
-- Messages are matched exactly by server/modules/timesheets/constants.ts
-- (TIME_DB_MESSAGES) and contain no record values.
--
-- Lock order inside the guards (same as the services, which take these
-- locks first so the guards only re-acquire them):
--   client FOR SHARE → project FOR SHARE → employee FOR SHARE →
--   project_assignment rows FOR SHARE → time_entry FOR UPDATE (sessions).

-- ---------------------------------------------------------------- timezone

-- The company timezone used for work dates (lib/company-time.ts
-- DEFAULT_COMPANY_TIMEZONE). A test asserts both are equal; changing the
-- company timezone needs a migration that replaces this function.
CREATE FUNCTION "chronexa_company_timezone"() RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT 'Asia/Dhaka'::text $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- shared

-- No TRUNCATE on any time table (statement-level).
CREATE FUNCTION "chronexa_time_no_truncate"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Time records cannot be truncated'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint

-- Refuses writes of an archived client or project. Locks client, then
-- project, FOR SHARE so archiving waits for (or is waited on by) the write.
CREATE FUNCTION "chronexa_time_project_writable"(pid uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  cid uuid;
  c_archived timestamptz;
  p_archived timestamptz;
BEGIN
  -- A project's client_id never changes, so reading it without a lock is safe.
  SELECT p.client_id INTO cid FROM "project" p WHERE p.id = pid;
  SELECT c.archived_at INTO c_archived FROM "client" c WHERE c.id = cid FOR SHARE;
  IF c_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Time records of an archived client are read-only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.archived_at INTO p_archived FROM "project" p WHERE p.id = pid FOR SHARE;
  IF p_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Time records of an archived project are read-only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;
--> statement-breakpoint

-- Eligibility of an employee for a project on a work date (company
-- timezone): one of their assignment periods covers the date (assigned on
-- or before it, not removed before it; the removal day is covered), or the
-- employee is active and the project owner or a current team member.
-- Creating also needs an active employee (`require_active`).
CREATE FUNCTION "chronexa_time_check_eligible"(
  pid uuid, uid uuid, wdate date, require_active boolean
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  tz text := "chronexa_company_timezone"();
  e_status "employee_status";
  p_owner uuid;
  covered boolean := false;
  current_member boolean := false;
  a record;
BEGIN
  SELECT e.status INTO e_status FROM "employee" e WHERE e.user_id = uid FOR SHARE;
  IF require_active AND e_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Time can only be recorded for an active employee'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The project row is already share-locked by chronexa_time_project_writable.
  SELECT p.owner_user_id INTO p_owner FROM "project" p WHERE p.id = pid;
  FOR a IN
    SELECT pa.assigned_at, pa.removed_at FROM "project_assignment" pa
     WHERE pa.project_id = pid AND pa.user_id = uid
     ORDER BY pa.id FOR SHARE
  LOOP
    IF a.removed_at IS NULL THEN
      current_member := true;
    END IF;
    IF (a.assigned_at AT TIME ZONE tz)::date <= wdate
       AND (a.removed_at IS NULL OR (a.removed_at AT TIME ZONE tz)::date >= wdate) THEN
      covered := true;
    END IF;
  END LOOP;
  IF covered THEN
    RETURN;
  END IF;
  IF e_status = 'active' AND (p_owner = uid OR current_member) THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'The employee is not eligible to record time in this project on that date'
    USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint

CREATE FUNCTION "chronexa_time_require_read_committed"() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- Eligibility, overlap and archive checks read fresh rows after taking
  -- their locks; that needs a new snapshot per statement.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Time entries can only be changed in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
END;
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------- time_entry

-- * never deleted; the employee, project, creation details and idempotency
--   key never change; every update increases version by exactly one;
-- * a voided entry never changes; voiding changes only the void columns
--   (voided_at/by, void_reason, replaced_by_entry_id) and version/updated_*;
-- * archived client or project: read-only;
-- * insert: an active, eligible employee, a work date not in the future,
--   version 1, not voided;
-- * a work date change: eligible on the new date, not in the future
--   (the employee may be inactive: corrections of past work).
CREATE FUNCTION "chronexa_time_entry_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tz text := "chronexa_company_timezone"();
  void_cols text[] := ARRAY['voided_at', 'voided_by', 'void_reason',
    'replaced_by_entry_id', 'version', 'updated_by', 'updated_at', 'non_billable_minutes'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Time records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM "chronexa_time_require_read_committed"();

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.project_id <> OLD.project_id
       OR NEW.created_at <> OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.client_request_id IS DISTINCT FROM OLD.client_request_id
       OR NEW.request_hash IS DISTINCT FROM OLD.request_hash THEN
      RAISE EXCEPTION 'The employee, project and creation details of a time record never change'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'A time record''s version must increase by exactly one'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'A voided time entry cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.voided_at IS NOT NULL
       AND (to_jsonb(NEW) - void_cols) IS DISTINCT FROM (to_jsonb(OLD) - void_cols) THEN
      RAISE EXCEPTION 'Voiding a time entry cannot change anything else'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.version <> 1 THEN
      RAISE EXCEPTION 'A time record''s version must increase by exactly one'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.voided_at IS NOT NULL OR NEW.replaced_by_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'A voided time entry cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  PERFORM "chronexa_time_project_writable"(NEW.project_id);

  IF TG_OP = 'INSERT' OR NEW.work_date <> OLD.work_date THEN
    IF NEW.work_date > (now() AT TIME ZONE tz)::date THEN
      RAISE EXCEPTION 'Time cannot be recorded for a future date'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM "chronexa_time_check_eligible"(
      NEW.project_id, NEW.user_id, NEW.work_date, TG_OP = 'INSERT');
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "time_entry_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "time_entry"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_time_entry_guard"();
--> statement-breakpoint
CREATE TRIGGER "time_entry_no_truncate"
  BEFORE TRUNCATE ON "time_entry"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_time_no_truncate"();
--> statement-breakpoint

-- ---------------------------------------------------------------- time_entry_session

-- * never deleted; a session is never changed, only superseded once
--   (superseded_at/by set from null), and not on a voided entry;
-- * insert: locks the entry FOR UPDATE (serialising concurrent session
--   writes of one entry), the entry is not voided, the session starts on
--   the entry's work date (company timezone), does not end in the future
--   (5 minutes of clock tolerance) and does not overlap a current session
--   of the same entry.
CREATE FUNCTION "chronexa_time_session_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tz text := "chronexa_company_timezone"();
  e_voided timestamptz;
  e_date date;
  keep text[] := ARRAY['superseded_at', 'superseded_by', 'minutes'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Time records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM "chronexa_time_require_read_committed"();

  SELECT te.voided_at, te.work_date INTO e_voided, e_date
    FROM "time_entry" te WHERE te.id = NEW.time_entry_id FOR UPDATE;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.superseded_at IS NOT NULL OR NEW.superseded_at IS NULL
       OR (to_jsonb(NEW) - keep) IS DISTINCT FROM (to_jsonb(OLD) - keep) THEN
      RAISE EXCEPTION 'Work sessions cannot be changed, only superseded once'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF e_voided IS NOT NULL THEN
      RAISE EXCEPTION 'Sessions of a voided time entry cannot change'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.superseded_at IS NOT NULL OR NEW.superseded_by IS NOT NULL THEN
    RAISE EXCEPTION 'Work sessions cannot be changed, only superseded once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF e_voided IS NOT NULL THEN
    RAISE EXCEPTION 'Sessions of a voided time entry cannot change'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.started_at AT TIME ZONE tz)::date <> e_date THEN
    RAISE EXCEPTION 'A work session must start on its entry''s work date'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.ended_at > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'A work session cannot end in the future'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "time_entry_session" s
     WHERE s.time_entry_id = NEW.time_entry_id
       AND s.superseded_at IS NULL
       AND s.id <> NEW.id
       AND s.started_at < NEW.ended_at
       AND s.ended_at > NEW.started_at
  ) THEN
    RAISE EXCEPTION 'Work sessions of one time entry cannot overlap'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "time_entry_session_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "time_entry_session"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_time_session_guard"();
--> statement-breakpoint
CREATE TRIGGER "time_entry_session_no_truncate"
  BEFORE TRUNCATE ON "time_entry_session"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_time_no_truncate"();
--> statement-breakpoint

-- At commit (deferred): an entry's sessions_minutes equals the sum of its
-- current sessions; a duration entry has no current session; a sessions
-- entry has at least one; every current session starts on the entry's work
-- date. Fires for entry and session writes, so the order of the writes
-- inside one transaction does not matter.
CREATE FUNCTION "chronexa_time_entry_sessions_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tz text := "chronexa_company_timezone"();
  eid uuid;
  e record;
  n integer;
  total integer;
  wrong_day integer;
BEGIN
  IF TG_TABLE_NAME = 'time_entry' THEN
    eid := NEW.id;
  ELSE
    eid := NEW.time_entry_id;
  END IF;
  SELECT te.mode, te.sessions_minutes, te.work_date INTO e
    FROM "time_entry" te WHERE te.id = eid;
  SELECT count(*), coalesce(sum(s.minutes), 0),
         count(*) FILTER (WHERE (s.started_at AT TIME ZONE tz)::date <> e.work_date)
    INTO n, total, wrong_day
    FROM "time_entry_session" s
   WHERE s.time_entry_id = eid AND s.superseded_at IS NULL;
  IF (e.mode = 'duration' AND n > 0) OR (e.mode = 'sessions' AND n = 0) THEN
    RAISE EXCEPTION 'A time entry''s sessions do not match its mode'
      USING ERRCODE = 'check_violation';
  END IF;
  IF e.mode = 'sessions' AND e.sessions_minutes IS DISTINCT FROM total THEN
    RAISE EXCEPTION 'A time entry''s session total does not match its current sessions'
      USING ERRCODE = 'check_violation';
  END IF;
  IF wrong_day > 0 THEN
    RAISE EXCEPTION 'A work session must start on its entry''s work date'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "time_entry_sessions_check"
  AFTER INSERT OR UPDATE ON "time_entry"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_time_entry_sessions_check"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "time_entry_session_sessions_check"
  AFTER INSERT OR UPDATE ON "time_entry_session"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_time_entry_sessions_check"();
--> statement-breakpoint

-- ---------------------------------------------------------------- time_budget and project_time_setting

-- * never deleted; project (and task) and creation details never change;
--   version starts at 1 and increases by exactly one;
-- * archived client or project: read-only (completed and cancelled
--   projects can still be corrected).
CREATE FUNCTION "chronexa_time_plan_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Time records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.project_id <> OLD.project_id OR NEW.created_at <> OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR (TG_TABLE_NAME = 'time_budget'
           AND (to_jsonb(NEW) ->> 'id' <> to_jsonb(OLD) ->> 'id'
                OR (to_jsonb(NEW) ->> 'task_id') IS DISTINCT FROM (to_jsonb(OLD) ->> 'task_id'))) THEN
      RAISE EXCEPTION 'The employee, project and creation details of a time record never change'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'A time record''s version must increase by exactly one'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.version <> 1 THEN
    RAISE EXCEPTION 'A time record''s version must increase by exactly one'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM "chronexa_time_project_writable"(NEW.project_id);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "time_budget_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "time_budget"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_time_plan_guard"();
--> statement-breakpoint
CREATE TRIGGER "time_budget_no_truncate"
  BEFORE TRUNCATE ON "time_budget"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_time_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_time_setting_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "project_time_setting"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_time_plan_guard"();
--> statement-breakpoint
CREATE TRIGGER "project_time_setting_no_truncate"
  BEFORE TRUNCATE ON "project_time_setting"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_time_no_truncate"();
