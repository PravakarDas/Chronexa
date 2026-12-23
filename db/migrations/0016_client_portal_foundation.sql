CREATE TYPE "public"."portal_access_status" AS ENUM('active', 'inactive', 'removed');--> statement-breakpoint
CREATE TYPE "public"."portal_email_status" AS ENUM('pending', 'sent', 'failed');--> statement-breakpoint
CREATE TABLE "portal_access" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"identity_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"client_contact_id" uuid,
	"status" "portal_access_status" DEFAULT 'active' NOT NULL,
	"granted_by" uuid,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activation_email_sent_at" timestamp with time zone,
	"activation_email_status" "portal_email_status" DEFAULT 'pending' NOT NULL,
	"deactivated_at" timestamp with time zone,
	"removed_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "portal_access_identity_client_uq" UNIQUE("identity_id","client_id"),
	CONSTRAINT "portal_access_status_times_ck" CHECK (("portal_access"."status" = 'removed') = ("portal_access"."removed_at" is not null)
      and ("portal_access"."status" <> 'active' or "portal_access"."deactivated_at" is null)
      and ("portal_access"."status" <> 'inactive' or "portal_access"."deactivated_at" is not null)),
	CONSTRAINT "portal_access_email_sent_ck" CHECK ("portal_access"."activation_email_status" <> 'sent' or "portal_access"."activation_email_sent_at" is not null),
	CONSTRAINT "portal_access_version_ck" CHECK ("portal_access"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "portal_identity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(254) NOT NULL,
	"email_verified_at" timestamp with time zone,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "portal_identity_email_unique" UNIQUE("email"),
	CONSTRAINT "portal_identity_email_normalised_ck" CHECK ("portal_identity"."email" = lower(trim("portal_identity"."email")) and "portal_identity"."email" ~ '^[^[:space:]@]+@[^[:space:]@]+$')
);
--> statement-breakpoint
CREATE TABLE "portal_login_token" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"identity_id" uuid NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "portal_login_token_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "portal_login_token_hash_format_ck" CHECK ("portal_login_token"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "portal_login_token_expiry_ck" CHECK ("portal_login_token"."expires_at" > "portal_login_token"."created_at" and "portal_login_token"."expires_at" <= "portal_login_token"."created_at" + interval '60 minutes'),
	CONSTRAINT "portal_login_token_consumed_ck" CHECK ("portal_login_token"."consumed_at" is null or ("portal_login_token"."revoked_at" is null and "portal_login_token"."consumed_at" < "portal_login_token"."expires_at"))
);
--> statement-breakpoint
CREATE TABLE "portal_rate_limit" (
	"key" varchar(200) PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "portal_rate_limit_key_ck" CHECK (length(trim("portal_rate_limit"."key")) > 0 and position('@' in "portal_rate_limit"."key") = 0),
	CONSTRAINT "portal_rate_limit_count_ck" CHECK ("portal_rate_limit"."count" >= 1),
	CONSTRAINT "portal_rate_limit_window_ck" CHECK ("portal_rate_limit"."expires_at" > "portal_rate_limit"."window_started_at")
);
--> statement-breakpoint
CREATE TABLE "portal_session" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"identity_id" uuid NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "portal_session_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "portal_session_hash_format_ck" CHECK ("portal_session"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "portal_session_expiry_ck" CHECK ("portal_session"."expires_at" > "portal_session"."created_at" and "portal_session"."expires_at" <= "portal_session"."created_at" + interval '60 minutes')
);
--> statement-breakpoint
ALTER TABLE "client" ADD COLUMN "portal_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "visibility" "record_visibility" DEFAULT 'internal' NOT NULL;--> statement-breakpoint
ALTER TABLE "portal_access" ADD CONSTRAINT "portal_access_identity_id_portal_identity_id_fk" FOREIGN KEY ("identity_id") REFERENCES "public"."portal_identity"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal_access" ADD CONSTRAINT "portal_access_client_id_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."client"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal_access" ADD CONSTRAINT "portal_access_granted_by_user_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Moved up by hand: the next foreign key needs this constraint.
ALTER TABLE "client_contact" ADD CONSTRAINT "client_contact_client_id_uq" UNIQUE("client_id","id");--> statement-breakpoint
ALTER TABLE "portal_access" ADD CONSTRAINT "portal_access_contact_fk" FOREIGN KEY ("client_id","client_contact_id") REFERENCES "public"."client_contact"("client_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal_login_token" ADD CONSTRAINT "portal_login_token_identity_id_portal_identity_id_fk" FOREIGN KEY ("identity_id") REFERENCES "public"."portal_identity"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portal_session" ADD CONSTRAINT "portal_session_identity_id_portal_identity_id_fk" FOREIGN KEY ("identity_id") REFERENCES "public"."portal_identity"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "portal_access_client_status_idx" ON "portal_access" USING btree ("client_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "portal_login_token_open_uq" ON "portal_login_token" USING btree ("identity_id") WHERE "portal_login_token"."consumed_at" is null and "portal_login_token"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "portal_login_token_expires_idx" ON "portal_login_token" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "portal_rate_limit_expires_idx" ON "portal_rate_limit" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "portal_session_identity_idx" ON "portal_session" USING btree ("identity_id");--> statement-breakpoint
CREATE INDEX "portal_session_expires_idx" ON "portal_session" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "client" ADD CONSTRAINT "client_portal_archived_ck" CHECK ("client"."archived_at" is null or not "client"."portal_enabled");
--> statement-breakpoint
-- ---------------------------------------------------------------- guards
-- Client portal foundation (Module 13, phase 13.1). Everything above this
-- line was generated by drizzle-kit (one statement moved, marked above);
-- everything below is hand-written. Migrations 0000-0015 are unchanged.
--
-- Four existing guard functions are replaced (CREATE OR REPLACE keeps their
-- triggers and so the firing order). Each is the earlier body plus only the
-- addition described here; existing messages are unchanged.
--
-- True when an UPDATE changes the client visibility, adds exactly one to
-- version and otherwise touches only updated_by / updated_at. Every other
-- column, including ones added later, must be equal.
CREATE FUNCTION "chronexa_visibility_only_change"(old_row jsonb, new_row jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT new_row->>'visibility' IS DISTINCT FROM old_row->>'visibility'
     AND (new_row->>'version')::integer = (old_row->>'version')::integer + 1
     AND new_row - ARRAY['visibility', 'version', 'updated_by', 'updated_at']
       = old_row - ARRAY['visibility', 'version', 'updated_by', 'updated_at'];
$$;
--> statement-breakpoint
-- 0005 body. Added: archiving switches the portal off; restoring leaves it
-- off. While archived, the read-only rule above already refuses any change.
CREATE OR REPLACE FUNCTION "chronexa_client_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Clients cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.code <> OLD.code OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Client codes and identities cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'An archived client is read-only; restore it first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL THEN
    NEW.portal_enabled := false;
  ELSIF OLD.archived_at IS NOT NULL AND NEW.portal_enabled THEN
    RAISE EXCEPTION 'A client restore cannot enable the client portal; enable it after restoring'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- 0007 body. Added: an archived project can be hidden from the portal
-- (client_visible to internal, nothing else), never published. The archived
-- client check still runs first, and project_restore_guard still refuses a
-- restore that also changes the visibility.
CREATE OR REPLACE FUNCTION "chronexa_project_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c_status "client_status";
  c_archived timestamptz;
  s_active boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Projects cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id <> OLD.id OR NEW.code <> OLD.code
      OR NEW.client_id <> OLD.client_id OR NEW.created_at <> OLD.created_at) THEN
    RAISE EXCEPTION 'Project codes, clients and identities cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT c.status, c.archived_at INTO c_status, c_archived
    FROM "client" c WHERE c.id = NEW.client_id FOR SHARE;
  IF c_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Projects of an archived client are read-only; restore the client first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF c_status <> 'active' THEN
      RAISE EXCEPTION 'New projects need an active client'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NOT NULL THEN
      IF NEW.visibility = 'internal'
         AND "chronexa_visibility_only_change"(to_jsonb(OLD), to_jsonb(NEW)) THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'An archived project is read-only; restore it first'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status_id <> OLD.status_id
       AND OLD.status_category IN ('completed', 'cancelled')
       AND NEW.status_category IN ('completed', 'cancelled') THEN
      RAISE EXCEPTION 'A closed project must be reopened before it can be closed differently'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status_category IN ('completed', 'cancelled')
       AND NEW.status_category IN ('open', 'on_hold')
       AND c_status <> 'active' THEN
      RAISE EXCEPTION 'Reopening a project needs an active client'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.status_id <> OLD.status_id THEN
    SELECT s.is_active INTO s_active
      FROM "project_status" s WHERE s.id = NEW.status_id FOR SHARE;
    IF s_active IS NOT TRUE THEN
      RAISE EXCEPTION 'An inactive project status cannot be chosen'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- 0009 body. Added: in a completed or cancelled project, a task's client
-- visibility can change in either direction, and nothing else. The archived
-- client and archived project checks still run first.
CREATE OR REPLACE FUNCTION "chronexa_task_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cid uuid;
  c_archived timestamptz;
  p_category "project_status_category";
  p_archived timestamptz;
  p_owner uuid;
  o_status "employee_status";
  s_active boolean;
  m_status "milestone_status";
  parent_category "project_status_category";
  reopening boolean := false;
  completing boolean := false;
  tree_change boolean := false;
  anc uuid[];
  sub uuid[];
  parent_level integer;
  sub_height integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Tasks cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id <> OLD.id OR NEW.code <> OLD.code
      OR NEW.project_id <> OLD.project_id OR NEW.created_at <> OLD.created_at) THEN
    RAISE EXCEPTION 'Task codes, projects and identities cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- A project's client_id never changes, so reading it without a lock is safe.
  SELECT p.client_id INTO cid FROM "project" p WHERE p.id = NEW.project_id;
  SELECT c.archived_at INTO c_archived FROM "client" c WHERE c.id = cid FOR SHARE;
  IF c_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Tasks and milestones of an archived client are read-only; restore the client first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.status_category, p.archived_at, p.owner_user_id
    INTO p_category, p_archived, p_owner
    FROM "project" p WHERE p.id = NEW.project_id FOR SHARE;
  IF p_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Tasks and milestones of an archived project are read-only; restore the project first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_category IN ('completed', 'cancelled') THEN
    IF TG_OP = 'UPDATE'
       AND "chronexa_visibility_only_change"(to_jsonb(OLD), to_jsonb(NEW)) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Tasks and milestones of a completed or cancelled project are read-only; reopen the project first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status_category NOT IN ('open', 'on_hold') THEN
      RAISE EXCEPTION 'A new task must start in an open or on-hold status'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    reopening := OLD.status_category IN ('completed', 'cancelled')
             AND NEW.status_category IN ('open', 'on_hold');
    completing := NEW.status_category = 'completed'
              AND OLD.status_category <> 'completed';
    IF NEW.status_id <> OLD.status_id
       AND OLD.status_category IN ('completed', 'cancelled')
       AND NEW.status_category IN ('completed', 'cancelled') THEN
      RAISE EXCEPTION 'A closed task must be reopened before it can be closed differently'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  tree_change := NEW.parent_task_id IS NOT NULL
             AND (TG_OP = 'INSERT' OR NEW.parent_task_id IS DISTINCT FROM OLD.parent_task_id);

  IF (tree_change OR completing OR (reopening AND NEW.parent_task_id IS NOT NULL))
     AND current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Tasks cannot be nested, completed or reopened in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
      USING ERRCODE = 'feature_not_supported';
  END IF;

  IF TG_OP = 'INSERT' OR NEW.status_id <> OLD.status_id THEN
    SELECT s.is_active INTO s_active
      FROM "task_status" s WHERE s.id = NEW.status_id FOR SHARE;
    IF s_active IS NOT TRUE THEN
      RAISE EXCEPTION 'An inactive task status cannot be chosen'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.milestone_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.milestone_id IS DISTINCT FROM OLD.milestone_id) THEN
    SELECT m.status INTO m_status
      FROM "milestone" m WHERE m.id = NEW.milestone_id FOR SHARE;
    IF m_status IS DISTINCT FROM 'open' THEN
      RAISE EXCEPTION 'Tasks can only be linked to an open milestone'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- Parent first (task rows), then employee rows: the lock order.
  IF tree_change OR (reopening AND NEW.parent_task_id IS NOT NULL) THEN
    SELECT t.status_category INTO parent_category
      FROM "task" t WHERE t.id = NEW.parent_task_id FOR SHARE;
    IF parent_category IN ('completed', 'cancelled') THEN
      RAISE EXCEPTION 'Subtasks cannot be added to, moved under or reopened under a completed or cancelled task'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF tree_change THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('chronexa:task-tree:' || NEW.project_id::text, 0));
    -- The new parent and its ancestors (bounded; the stored tree is acyclic,
    -- and walking stops at this task, which would mean a cycle).
    WITH RECURSIVE up(id, parent, lvl) AS (
      SELECT t.id, t.parent_task_id, 1 FROM "task" t WHERE t.id = NEW.parent_task_id
      UNION ALL
      SELECT t.id, t.parent_task_id, up.lvl + 1
        FROM "task" t JOIN up ON t.id = up.parent
       WHERE up.lvl < 12 AND up.id <> NEW.id
    )
    SELECT array_agg(up.id), max(up.lvl) INTO anc, parent_level FROM up;
    IF NEW.id = ANY(anc) THEN
      RAISE EXCEPTION 'A task cannot be moved under itself or one of its subtasks'
        USING ERRCODE = 'check_violation';
    END IF;
    -- This task and its subtasks (none yet for a new task).
    IF TG_OP = 'UPDATE' THEN
      WITH RECURSIVE down(id, depth) AS (
        SELECT NEW.id, 0
        UNION ALL
        SELECT t.id, down.depth + 1
          FROM "task" t JOIN down ON t.parent_task_id = down.id
         WHERE down.depth < 11
      )
      SELECT array_agg(down.id), max(down.depth) INTO sub, sub_height FROM down;
    ELSE
      sub := ARRAY[NEW.id];
      sub_height := 0;
    END IF;
    IF parent_level + 1 + sub_height > 10 THEN
      RAISE EXCEPTION 'Tasks can be nested at most 10 levels deep'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
      SELECT 1 FROM "task_dependency" d
       WHERE (d.predecessor_task_id = ANY(anc) AND d.successor_task_id = ANY(sub))
          OR (d.predecessor_task_id = ANY(sub) AND d.successor_task_id = ANY(anc))
    ) THEN
      RAISE EXCEPTION 'A task cannot be moved where it would depend on its own ancestor or subtask'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF completing THEN
    -- This row is locked by the UPDATE; subtask inserts and moves lock it
    -- FOR SHARE first, so this new statement sees every committed subtask.
    IF EXISTS (
      SELECT 1 FROM "task" c
       WHERE c.parent_task_id = NEW.id AND c.status_category IN ('open', 'on_hold')
    ) THEN
      RAISE EXCEPTION 'A task cannot be completed while it has open subtasks'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM 1 FROM "task" p
      JOIN "task_dependency" d ON d.predecessor_task_id = p.id
     WHERE d.successor_task_id = NEW.id
     ORDER BY p.id
       FOR SHARE OF p;
    IF EXISTS (
      SELECT 1 FROM "task" p
        JOIN "task_dependency" d ON d.predecessor_task_id = p.id
       WHERE d.successor_task_id = NEW.id AND p.status_category IN ('open', 'on_hold')
    ) THEN
      RAISE EXCEPTION 'A task cannot be completed while a predecessor is open'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' OR reopening THEN
    SELECT e.status INTO o_status FROM "employee" e WHERE e.user_id = p_owner FOR SHARE;
    IF o_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'This project''s owner is inactive. Choose an active owner.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR reopening OR NEW.owner_user_id <> OLD.owner_user_id THEN
    IF NOT "chronexa_lock_task_member"(NEW.project_id, NEW.owner_user_id) THEN
      RAISE EXCEPTION 'The task owner must be an active employee who is the project owner or a current team member'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- 0009 body. Added: the same exception for milestones.
CREATE OR REPLACE FUNCTION "chronexa_milestone_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cid uuid;
  c_archived timestamptz;
  p_category "project_status_category";
  p_archived timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Milestones cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id <> OLD.id OR NEW.project_id <> OLD.project_id
      OR NEW.created_at <> OLD.created_at) THEN
    RAISE EXCEPTION 'Milestone projects and identities cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.client_id INTO cid FROM "project" p WHERE p.id = NEW.project_id;
  SELECT c.archived_at INTO c_archived FROM "client" c WHERE c.id = cid FOR SHARE;
  IF c_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Tasks and milestones of an archived client are read-only; restore the client first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.status_category, p.archived_at INTO p_category, p_archived
    FROM "project" p WHERE p.id = NEW.project_id FOR SHARE;
  IF p_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Tasks and milestones of an archived project are read-only; restore the project first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_category IN ('completed', 'cancelled') THEN
    IF TG_OP = 'UPDATE'
       AND "chronexa_visibility_only_change"(to_jsonb(OLD), to_jsonb(NEW)) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Tasks and milestones of a completed or cancelled project are read-only; reopen the project first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.status <> 'open' THEN
    RAISE EXCEPTION 'A new milestone must start open'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- Portal identities are never deleted, and their email never changes.
CREATE FUNCTION "chronexa_portal_identity_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Portal identities cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.email <> OLD.email OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Portal identities and their email cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "portal_identity_guard"
  BEFORE UPDATE OR DELETE ON "portal_identity"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_portal_identity_guard"();
--> statement-breakpoint
-- Access records are never deleted or moved to another identity or client. A
-- removed record can only be granted again. While the client is archived,
-- access can only be deactivated or removed. The client is locked FOR SHARE,
-- so archiving waits for (or is waited on by) a grant; services lock it first.
CREATE FUNCTION "chronexa_portal_access_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  closing constant text[] := ARRAY['status', 'deactivated_at', 'removed_at', 'version', 'updated_at'];
  c_archived timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Portal access records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- ON DELETE SET NULL of granted_by, in any state.
    IF NEW.granted_by IS NULL AND to_jsonb(NEW) - 'granted_by' = to_jsonb(OLD) - 'granted_by' THEN
      RETURN NEW;
    END IF;
    IF NEW.id <> OLD.id OR NEW.identity_id <> OLD.identity_id OR NEW.client_id <> OLD.client_id THEN
      RAISE EXCEPTION 'Portal access cannot be moved to another identity or client'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.status = 'removed' AND NEW.status <> 'active' THEN
      RAISE EXCEPTION 'Removed portal access can only be granted again'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  SELECT c.archived_at INTO c_archived FROM "client" c WHERE c.id = NEW.client_id FOR SHARE;
  IF c_archived IS NOT NULL THEN
    IF TG_OP = 'UPDATE' AND NEW.status <> 'active' AND NEW.status <> OLD.status
       AND to_jsonb(NEW) - closing = to_jsonb(OLD) - closing THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Portal access of an archived client can only be deactivated or removed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "portal_access_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "portal_access"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_portal_access_guard"();
--> statement-breakpoint
-- Login tokens and sessions can only be closed, once: consumed_at (tokens)
-- or revoked_at. Never re-keyed, re-targeted, extended or reopened. Deleting
-- is allowed (expired rows are pruned): a deleted row can never be used.
CREATE FUNCTION "chronexa_portal_secret_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  IF n - ARRAY['consumed_at', 'revoked_at'] <> o - ARRAY['consumed_at', 'revoked_at'] THEN
    RAISE EXCEPTION 'Portal tokens and sessions cannot be changed or extended'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (o->>'consumed_at' IS NOT NULL AND n->>'consumed_at' IS DISTINCT FROM o->>'consumed_at')
     OR (o->>'revoked_at' IS NOT NULL AND n->>'revoked_at' IS DISTINCT FROM o->>'revoked_at') THEN
    RAISE EXCEPTION 'A closed portal token or session cannot be reopened'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "portal_login_token_guard"
  BEFORE UPDATE ON "portal_login_token"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_portal_secret_guard"();
--> statement-breakpoint
CREATE TRIGGER "portal_session_guard"
  BEFORE UPDATE ON "portal_session"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_portal_secret_guard"();
--> statement-breakpoint
CREATE TRIGGER "portal_identity_no_truncate"
  BEFORE TRUNCATE ON "portal_identity"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "portal_access_no_truncate"
  BEFORE TRUNCATE ON "portal_access"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
