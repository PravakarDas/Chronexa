-- Task & Milestone Management (additive). Creates administered task
-- statuses, milestones, tasks with subtasks, task assignment periods,
-- finish-to-start dependencies and the append-only task status history, with
-- integrity triggers and the six default task statuses. No existing table,
-- column, row or function is changed. New triggers on existing tables:
--   project            project_owner_guard, project_task_guard,
--                      project_task_ownership_check (deferred)
--   project_assignment project_assignment_task_ownership_check (deferred)
--   employee           employee_project_owner_guard,
--                      employee_task_ownership_check (deferred)
--
-- Task codes: TSK- followed by at least five digits from task_code_seq
-- (99999 → TSK-99999, 100000 → TSK-100000). The function is created right
-- after the sequence and before the tables, because "task"."code" defaults to
-- it.
--
-- Custom SQL added by hand to the generated file: this header, the function
-- below, and everything after the last generated index. Triggers and data are
-- not part of the Drizzle snapshot, so meta/0009_snapshot.json and the journal
-- stay exactly as generated.
--
-- Eligibility (one rule, docs/plans/task-milestone-management.md C3): an
-- employee is eligible in a project when they are active and are the project
-- owner or a current project team member. Task owners and assignees of open
-- tasks of non-archived projects are always eligible; there is no exception.
--
-- Lock order used by the services and by these triggers (docs/DATABASE.md):
--   actor rows (lockActor) → client → project → task → related tasks (id
--   order) → status / milestone / employee / project assignment rows.
-- Employee deactivation locks the affected projects, tasks and task
-- assignments before it updates the employee row, so it follows the same
-- order. Archived projects are never written by these rules.
CREATE TYPE "public"."milestone_status" AS ENUM('open', 'completed', 'cancelled');--> statement-breakpoint
CREATE SEQUENCE "public"."task_code_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE FUNCTION "chronexa_next_task_code"() RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n bigint;
BEGIN
  n := nextval('public.task_code_seq');
  RETURN 'TSK-' || lpad(n::text, greatest(5, length(n::text)), '0');
END;
$$;
--> statement-breakpoint
CREATE TABLE "milestone" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" varchar(200) NOT NULL,
	"description" text,
	"due_date" date,
	"status" "milestone_status" DEFAULT 'open' NOT NULL,
	"completed_at" timestamp with time zone,
	"completed_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"visibility" "record_visibility" DEFAULT 'internal' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "milestone_project_id_uq" UNIQUE("project_id","id"),
	CONSTRAINT "milestone_name_not_blank_ck" CHECK (length(trim("milestone"."name")) > 0),
	CONSTRAINT "milestone_description_length_ck" CHECK ("milestone"."description" is null or length("milestone"."description") <= 10000),
	CONSTRAINT "milestone_completed_ck" CHECK (("milestone"."status" = 'completed') = ("milestone"."completed_at" is not null)),
	CONSTRAINT "milestone_cancelled_ck" CHECK (("milestone"."status" = 'cancelled') = ("milestone"."cancelled_at" is not null)),
	CONSTRAINT "milestone_sort_order_ck" CHECK ("milestone"."sort_order" between -100000 and 100000),
	CONSTRAINT "milestone_version_ck" CHECK ("milestone"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "task" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(20) DEFAULT chronexa_next_task_code() NOT NULL,
	"project_id" uuid NOT NULL,
	"parent_task_id" uuid,
	"milestone_id" uuid,
	"name" varchar(200) NOT NULL,
	"description" text,
	"status_id" uuid NOT NULL,
	"status_category" "project_status_category" NOT NULL,
	"priority" "project_priority" DEFAULT 'medium' NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"start_date" date,
	"due_date" date,
	"completed_at" timestamp with time zone,
	"completed_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"visibility" "record_visibility" DEFAULT 'internal' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_code_unique" UNIQUE("code"),
	CONSTRAINT "task_project_id_uq" UNIQUE("project_id","id"),
	CONSTRAINT "task_code_format_ck" CHECK ("task"."code" ~ '^TSK-[0-9]{5,}$'),
	CONSTRAINT "task_name_not_blank_ck" CHECK (length(trim("task"."name")) > 0),
	CONSTRAINT "task_parent_not_self_ck" CHECK ("task"."parent_task_id" is null or "task"."parent_task_id" <> "task"."id"),
	CONSTRAINT "task_dates_ck" CHECK ("task"."due_date" is null or "task"."start_date" is null or "task"."due_date" >= "task"."start_date"),
	CONSTRAINT "task_completed_ck" CHECK (("task"."status_category" = 'completed') = ("task"."completed_at" is not null)),
	CONSTRAINT "task_cancelled_ck" CHECK (("task"."status_category" = 'cancelled') = ("task"."cancelled_at" is not null)),
	CONSTRAINT "task_description_length_ck" CHECK ("task"."description" is null or length("task"."description") <= 20000),
	CONSTRAINT "task_sort_order_ck" CHECK ("task"."sort_order" between -100000 and 100000),
	CONSTRAINT "task_version_ck" CHECK ("task"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "task_assignment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"assigned_by" uuid,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "task_assignment_removed_ck" CHECK ("task_assignment"."removed_at" is null or "task_assignment"."removed_at" >= "task_assignment"."assigned_at")
);
--> statement-breakpoint
CREATE TABLE "task_dependency" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"predecessor_task_id" uuid NOT NULL,
	"successor_task_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_dependency_pair_uq" UNIQUE("predecessor_task_id","successor_task_id"),
	CONSTRAINT "task_dependency_not_self_ck" CHECK ("task_dependency"."predecessor_task_id" <> "task_dependency"."successor_task_id")
);
--> statement-breakpoint
CREATE TABLE "task_status" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" varchar(60) NOT NULL,
	"category" "project_status_category" NOT NULL,
	"color" varchar(20) DEFAULT 'gray' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_status_id_category_uq" UNIQUE("id","category"),
	CONSTRAINT "task_status_label_not_blank_ck" CHECK (length(trim("task_status"."label")) > 0),
	CONSTRAINT "task_status_color_ck" CHECK ("task_status"."color" in ('gray', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'purple')),
	CONSTRAINT "task_status_sort_order_ck" CHECK ("task_status"."sort_order" between -100000 and 100000),
	CONSTRAINT "task_status_default_active_ck" CHECK (not "task_status"."is_default" or ("task_status"."is_active" and "task_status"."category" = 'open')),
	CONSTRAINT "task_status_version_ck" CHECK ("task_status"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "task_status_change" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"from_status_id" uuid,
	"from_category" "project_status_category",
	"to_status_id" uuid NOT NULL,
	"to_category" "project_status_category" NOT NULL,
	"due_date" date,
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_status_change_from_ck" CHECK (("task_status_change"."from_status_id" is null) = ("task_status_change"."from_category" is null))
);
--> statement-breakpoint
ALTER TABLE "milestone" ADD CONSTRAINT "milestone_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone" ADD CONSTRAINT "milestone_completed_by_user_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone" ADD CONSTRAINT "milestone_cancelled_by_user_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone" ADD CONSTRAINT "milestone_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "milestone" ADD CONSTRAINT "milestone_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_owner_user_id_employee_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_completed_by_user_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_cancelled_by_user_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_status_fk" FOREIGN KEY ("status_id","status_category") REFERENCES "public"."task_status"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_parent_fk" FOREIGN KEY ("project_id","parent_task_id") REFERENCES "public"."task"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_milestone_fk" FOREIGN KEY ("project_id","milestone_id") REFERENCES "public"."milestone"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_assignment" ADD CONSTRAINT "task_assignment_user_id_employee_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_assignment" ADD CONSTRAINT "task_assignment_assigned_by_user_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_assignment" ADD CONSTRAINT "task_assignment_removed_by_user_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_assignment" ADD CONSTRAINT "task_assignment_task_fk" FOREIGN KEY ("project_id","task_id") REFERENCES "public"."task"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_dependency" ADD CONSTRAINT "task_dependency_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_dependency" ADD CONSTRAINT "task_dependency_predecessor_fk" FOREIGN KEY ("project_id","predecessor_task_id") REFERENCES "public"."task"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_dependency" ADD CONSTRAINT "task_dependency_successor_fk" FOREIGN KEY ("project_id","successor_task_id") REFERENCES "public"."task"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_status" ADD CONSTRAINT "task_status_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_status" ADD CONSTRAINT "task_status_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_status_change" ADD CONSTRAINT "task_status_change_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_status_change" ADD CONSTRAINT "task_status_change_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_status_change" ADD CONSTRAINT "task_status_change_from_status_id_task_status_id_fk" FOREIGN KEY ("from_status_id") REFERENCES "public"."task_status"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_status_change" ADD CONSTRAINT "task_status_change_to_status_id_task_status_id_fk" FOREIGN KEY ("to_status_id") REFERENCES "public"."task_status"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_status_change" ADD CONSTRAINT "task_status_change_changed_by_user_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "milestone_project_sort_idx" ON "milestone" USING btree ("project_id","sort_order");--> statement-breakpoint
CREATE INDEX "milestone_open_due_idx" ON "milestone" USING btree ("due_date") WHERE "milestone"."status" = 'open';--> statement-breakpoint
CREATE INDEX "task_project_parent_idx" ON "task" USING btree ("project_id","parent_task_id");--> statement-breakpoint
CREATE INDEX "task_project_category_idx" ON "task" USING btree ("project_id","status_category");--> statement-breakpoint
CREATE INDEX "task_parent_idx" ON "task" USING btree ("parent_task_id");--> statement-breakpoint
CREATE INDEX "task_milestone_idx" ON "task" USING btree ("milestone_id");--> statement-breakpoint
CREATE INDEX "task_owner_idx" ON "task" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "task_status_idx" ON "task" USING btree ("status_id");--> statement-breakpoint
CREATE INDEX "task_project_name_lower_idx" ON "task" USING btree ("project_id",lower("name"));--> statement-breakpoint
CREATE INDEX "task_created_idx" ON "task" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "task_open_due_idx" ON "task" USING btree ("due_date") WHERE "task"."status_category" in ('open', 'on_hold');--> statement-breakpoint
CREATE UNIQUE INDEX "task_assignment_current_uq" ON "task_assignment" USING btree ("task_id","user_id") WHERE "task_assignment"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "task_assignment_user_current_idx" ON "task_assignment" USING btree ("user_id","task_id") WHERE "task_assignment"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "task_assignment_project_user_current_idx" ON "task_assignment" USING btree ("project_id","user_id") WHERE "task_assignment"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "task_assignment_task_idx" ON "task_assignment" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "task_dependency_successor_idx" ON "task_dependency" USING btree ("successor_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_status_label_lower_uq" ON "task_status" USING btree (lower("label"));--> statement-breakpoint
CREATE UNIQUE INDEX "task_status_default_uq" ON "task_status" USING btree ("is_default") WHERE "task_status"."is_default";--> statement-breakpoint
CREATE INDEX "task_status_sort_idx" ON "task_status" USING btree ("sort_order");--> statement-breakpoint
CREATE INDEX "task_status_change_task_idx" ON "task_status_change" USING btree ("task_id","changed_at");--> statement-breakpoint
CREATE INDEX "task_status_change_project_idx" ON "task_status_change" USING btree ("project_id","changed_at");
--> statement-breakpoint
-- The sequence belongs to task.code: never shared, and TRUNCATE ... RESTART
-- IDENTITY (test resets only) restarts it.
ALTER SEQUENCE "public"."task_code_seq" OWNED BY "public"."task"."code";
--> statement-breakpoint
-- ---------------------------------------------------------------- statuses
-- Same rules as project statuses (migration 0007): never deleted; id,
-- category and created_at never change.
CREATE FUNCTION "chronexa_task_status_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Task statuses cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.category <> OLD.category OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'A task status category cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "task_status_guard"
  BEFORE UPDATE OR DELETE ON "task_status"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_status_guard"();
--> statement-breakpoint
-- At commit: every category keeps an active status and exactly one default
-- status exists. Advisory lock, then a new READ COMMITTED snapshot (the 0006
-- pattern); SERIALIZABLE aborts one side (40001); REPEATABLE READ is refused.
CREATE FUNCTION "chronexa_task_status_set_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  missing integer;
  defaults integer;
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Task statuses cannot be changed in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('chronexa:task-statuses', 0));
  SELECT count(*) INTO missing
    FROM unnest(enum_range(NULL::"project_status_category")) AS c(category)
   WHERE NOT EXISTS (
     SELECT 1 FROM "task_status" s WHERE s.category = c.category AND s.is_active
   );
  IF missing > 0 THEN
    RAISE EXCEPTION 'Every task status category needs at least one active status'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO defaults FROM "task_status" WHERE is_default;
  IF defaults <> 1 THEN
    RAISE EXCEPTION 'Exactly one default task status is required'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "task_status_set_check"
  AFTER INSERT OR UPDATE ON "task_status"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_status_set_check"();
--> statement-breakpoint
-- ---------------------------------------------------------------- eligibility
-- The single eligibility test (C3). Reads only; used by the immediate checks
-- below (after they have locked the rows involved) and by the deferred
-- ownership check at commit. Sees the calling statement's snapshot, including
-- earlier changes of the same transaction.
CREATE FUNCTION "chronexa_task_owner_eligible"(p_project uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
           SELECT 1 FROM "employee" e WHERE e.user_id = p_user AND e.status = 'active'
         )
     AND (EXISTS (
            SELECT 1 FROM "project" p WHERE p.id = p_project AND p.owner_user_id = p_user
          )
          OR EXISTS (
            SELECT 1 FROM "project_assignment" a
             WHERE a.project_id = p_project AND a.user_id = p_user AND a.removed_at IS NULL
          ));
$$;
--> statement-breakpoint
-- Locks what eligibility depends on (the employee row and their current team
-- assignment, FOR SHARE; the project row is already locked by the caller),
-- then tests it in a new statement. A concurrent deactivation or team removal
-- therefore waits for this transaction, or is seen after it commits.
CREATE FUNCTION "chronexa_lock_task_member"(p_project uuid, p_user uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  PERFORM 1 FROM "employee" e WHERE e.user_id = p_user FOR SHARE;
  PERFORM 1 FROM "project_assignment" a
    WHERE a.project_id = p_project AND a.user_id = p_user AND a.removed_at IS NULL
    FOR SHARE;
  RETURN "chronexa_task_owner_eligible"(p_project, p_user);
END;
$$;
--> statement-breakpoint
-- ---------------------------------------------------------------- tasks
-- Tasks are never deleted; id, code, project_id and created_at never change.
-- The client, then the project, are locked FOR SHARE (a concurrent client or
-- project lifecycle change waits, or is seen after it commits):
-- * tasks of an archived client or project are read-only;
-- * tasks of a completed or cancelled project are read-only (a project
--   cancellation cancels its open tasks before the project changes);
-- * a new task starts open or on hold, with an active status;
-- * new and reopened tasks need an active project owner;
-- * the owner of a new or reopened task, and a newly chosen owner, must be
--   eligible (C3);
-- * a closed task cannot move to another closed status: reopen it first;
-- * a task is linked only to an open milestone of its project (composite
--   foreign key for the project);
-- * subtasks: not under a closed task, no cycle, at most 10 levels, and no
--   dependency between the moved subtree and its new ancestors. Checked under
--   a per-project advisory lock with a new snapshot; REPEATABLE READ refused;
-- * completion is refused while a subtask or a predecessor is open. Subtask
--   inserts and re-parenting lock the parent FOR SHARE and dependency inserts
--   lock both tasks FOR SHARE, so they serialise with this row's UPDATE;
--   predecessors are locked FOR SHARE here, so a concurrent reopening waits.
CREATE FUNCTION "chronexa_task_guard"() RETURNS trigger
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
CREATE TRIGGER "task_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "task"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_guard"();
--> statement-breakpoint
-- Status history, written only here (SECURITY DEFINER: the runtime role has
-- no INSERT privilege on task_status_change, so history cannot be forged).
-- One row on creation and one per status change, with category snapshots and
-- the due date at the time of the change.
CREATE FUNCTION "chronexa_task_status_history"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO "task_status_change" (
      "task_id", "project_id", "to_status_id", "to_category", "due_date", "changed_by"
    ) VALUES (
      NEW.id, NEW.project_id, NEW.status_id, NEW.status_category, NEW.due_date,
      COALESCE(NEW.updated_by, NEW.created_by)
    );
  ELSIF NEW.status_id <> OLD.status_id THEN
    INSERT INTO "task_status_change" (
      "task_id", "project_id", "from_status_id", "from_category",
      "to_status_id", "to_category", "due_date", "changed_by"
    ) VALUES (
      NEW.id, NEW.project_id, OLD.status_id, OLD.status_category,
      NEW.status_id, NEW.status_category, NEW.due_date, NEW.updated_by
    );
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "task_status_history"
  AFTER INSERT OR UPDATE ON "task"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_status_history"();
--> statement-breakpoint
CREATE FUNCTION "chronexa_task_status_change_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Task status history cannot be changed or deleted'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "task_status_change_guard"
  BEFORE UPDATE OR DELETE ON "task_status_change"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_status_change_guard"();
--> statement-breakpoint
-- ---------------------------------------------------------------- milestones
-- Never deleted; id, project_id and created_at never change; read-only under
-- an archived client, an archived project, or a completed or cancelled
-- project (a project cancellation cancels open milestones first). A new
-- milestone starts open.
CREATE FUNCTION "chronexa_milestone_guard"() RETURNS trigger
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
CREATE TRIGGER "milestone_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "milestone"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_milestone_guard"();
--> statement-breakpoint
-- ---------------------------------------------------------------- children
-- Task assignments and dependencies never move to another task or project
-- and are read-only under an archived client or project (never written by
-- any rule, including employee deactivation) and in a completed or cancelled
-- project, with one exception: recording the removal of a current task
-- assignment whose employee is no longer eligible (deactivated, or no longer
-- the project owner or a team member). Only dependency rows may be deleted.
-- Lock order: client, then project (FOR SHARE).
CREATE FUNCTION "chronexa_task_child_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pid uuid;
  cid uuid;
  c_archived timestamptz;
  p_archived timestamptz;
  p_category "project_status_category";
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME <> 'task_dependency' THEN
      RAISE EXCEPTION 'Task assignments cannot be deleted'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    pid := OLD.project_id;
  ELSE
    IF TG_OP = 'UPDATE' AND NEW.project_id <> OLD.project_id THEN
      RAISE EXCEPTION 'Task records cannot move to another task or project'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'task_assignment' THEN
      IF NEW.task_id <> OLD.task_id THEN
        RAISE EXCEPTION 'Task records cannot move to another task or project'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;
    pid := NEW.project_id;
  END IF;
  SELECT p.client_id INTO cid FROM "project" p WHERE p.id = pid;
  SELECT c.archived_at INTO c_archived FROM "client" c WHERE c.id = cid FOR SHARE;
  IF c_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Tasks and milestones of an archived client are read-only; restore the client first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.archived_at, p.status_category INTO p_archived, p_category
    FROM "project" p WHERE p.id = pid FOR SHARE;
  IF p_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Tasks and milestones of an archived project are read-only; restore the project first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_category IN ('completed', 'cancelled') THEN
    IF TG_TABLE_NAME = 'task_assignment' AND TG_OP = 'UPDATE' THEN
      IF OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL
         AND NOT "chronexa_task_owner_eligible"(NEW.project_id, NEW.user_id) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'Tasks and milestones of a completed or cancelled project are read-only; reopen the project first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "task_assignment_child_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "task_assignment"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_child_guard"();
--> statement-breakpoint
CREATE TRIGGER "task_dependency_child_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "task_dependency"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_child_guard"();
--> statement-breakpoint
-- Task assignment periods: a new assignment starts current and only for an
-- eligible employee (the employee and their team assignment are locked FOR
-- SHARE, so a concurrent deactivation or team removal waits or is seen).
-- Afterwards only the removal can be recorded, once.
CREATE FUNCTION "chronexa_task_assignment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.removed_at IS NOT NULL OR NEW.removed_by IS NOT NULL THEN
      RAISE EXCEPTION 'A new task assignment cannot start removed'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT "chronexa_lock_task_member"(NEW.project_id, NEW.user_id) THEN
      RAISE EXCEPTION 'Only active employees who are the project owner or a current team member can be assigned to tasks'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.removed_at IS NOT NULL THEN
    RAISE EXCEPTION 'A removed task assignment cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id
     OR NEW.assigned_at <> OLD.assigned_at
     OR NEW.assigned_by IS DISTINCT FROM OLD.assigned_by THEN
    RAISE EXCEPTION 'Only the removal of a task assignment can be recorded'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "task_assignment_guard"
  BEFORE INSERT OR UPDATE ON "task_assignment"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_assignment_guard"();
--> statement-breakpoint
-- Dependencies are added or deleted, never changed. A new dependency: both
-- tasks locked FOR SHARE (a concurrent completion of the successor or
-- reopening of the predecessor serialises with it), then the per-project tree
-- lock and a new snapshot: at most 50 predecessors, no ancestor/descendant
-- pair, no cycle. REPEATABLE READ refused.
CREATE FUNCTION "chronexa_task_dependency_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Task dependencies cannot be changed; remove and add them'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Task dependencies cannot be added in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM 1 FROM "task" t
    WHERE t.id IN (NEW.predecessor_task_id, NEW.successor_task_id)
    ORDER BY t.id
    FOR SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('chronexa:task-tree:' || NEW.project_id::text, 0));
  SELECT count(*) INTO n FROM "task_dependency" d WHERE d.successor_task_id = NEW.successor_task_id;
  IF n >= 50 THEN
    RAISE EXCEPTION 'A task can have at most 50 predecessors'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    WITH RECURSIVE up(id, parent, lvl) AS (
      SELECT t.id, t.parent_task_id, 0 FROM "task" t WHERE t.id = NEW.successor_task_id
      UNION ALL
      SELECT t.id, t.parent_task_id, up.lvl + 1 FROM "task" t JOIN up ON t.id = up.parent WHERE up.lvl < 12
    ) SELECT 1 FROM up WHERE up.id = NEW.predecessor_task_id
  ) OR EXISTS (
    WITH RECURSIVE up(id, parent, lvl) AS (
      SELECT t.id, t.parent_task_id, 0 FROM "task" t WHERE t.id = NEW.predecessor_task_id
      UNION ALL
      SELECT t.id, t.parent_task_id, up.lvl + 1 FROM "task" t JOIN up ON t.id = up.parent WHERE up.lvl < 12
    ) SELECT 1 FROM up WHERE up.id = NEW.successor_task_id
  ) THEN
    RAISE EXCEPTION 'A task cannot depend on its own ancestor or subtask, or the reverse'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Everything reachable from the successor through dependencies (UNION
  -- removes duplicates, so this terminates).
  IF EXISTS (
    WITH RECURSIVE reach(id) AS (
      SELECT NEW.successor_task_id
      UNION
      SELECT d.successor_task_id FROM "task_dependency" d JOIN reach r ON d.predecessor_task_id = r.id
    ) SELECT 1 FROM reach WHERE reach.id = NEW.predecessor_task_id
  ) THEN
    RAISE EXCEPTION 'This dependency would create a cycle'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "task_dependency_guard"
  BEFORE INSERT OR UPDATE ON "task_dependency"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_dependency_guard"();
--> statement-breakpoint
-- ---------------------------------------------------------------- projects
-- New triggers on "project"; the 0007 and 0008 functions are unchanged.
-- BEFORE triggers run in name order: project_guard, project_owner_guard,
-- project_restore_guard, project_task_guard.
--
-- A new or changed project owner must be an active employee. The employee
-- row is locked FOR SHARE, so a concurrent deactivation waits or is seen. A
-- restore (owner unchanged) is not checked: an archived project may keep an
-- inactive owner as history.
CREATE FUNCTION "chronexa_project_owner_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  e_status "employee_status";
BEGIN
  IF TG_OP = 'INSERT' OR NEW.owner_user_id <> OLD.owner_user_id THEN
    SELECT e.status INTO e_status FROM "employee" e WHERE e.user_id = NEW.owner_user_id FOR SHARE;
    IF e_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'The project owner must be an active employee'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_owner_guard"
  BEFORE INSERT OR UPDATE ON "project"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_owner_guard"();
--> statement-breakpoint
-- Closing a project (D8, C5): completion is refused while open or on-hold
-- tasks or open milestones remain; cancellation is refused while they
-- remain (the service cancels them first, in the same transaction, after the
-- user's confirmation). Completed and cancelled records are never changed
-- here. Task and milestone inserts and reopenings lock the project FOR SHARE
-- and this UPDATE holds its row lock, so the new statements below see every
-- committed one; REPEATABLE READ is refused.
CREATE FUNCTION "chronexa_project_task_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status_category IN ('open', 'on_hold')
     AND NEW.status_category IN ('completed', 'cancelled') THEN
    IF current_setting('transaction_isolation') = 'repeatable read' THEN
      RAISE EXCEPTION 'Projects cannot be completed or cancelled in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
        USING ERRCODE = 'feature_not_supported';
    END IF;
    IF NEW.status_category = 'completed' THEN
      IF EXISTS (
        SELECT 1 FROM "task" t
         WHERE t.project_id = NEW.id AND t.status_category IN ('open', 'on_hold')
      ) THEN
        RAISE EXCEPTION 'A project cannot be completed while it has open tasks'
          USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (
        SELECT 1 FROM "milestone" m WHERE m.project_id = NEW.id AND m.status = 'open'
      ) THEN
        RAISE EXCEPTION 'A project cannot be completed while it has open milestones'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF EXISTS (
        SELECT 1 FROM "task" t
         WHERE t.project_id = NEW.id AND t.status_category IN ('open', 'on_hold')
      ) OR EXISTS (
        SELECT 1 FROM "milestone" m WHERE m.project_id = NEW.id AND m.status = 'open'
      ) THEN
      RAISE EXCEPTION 'Cancel the open tasks and milestones of a project before cancelling it'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_task_guard"
  BEFORE UPDATE ON "project"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_task_guard"();
--> statement-breakpoint
-- ---------------------------------------------------------------- employees
-- An employee who owns a non-archived project cannot be made inactive: the
-- deactivation must first transfer those projects to an active replacement,
-- in the same transaction. Archived projects keep their owner and do not
-- block. A concurrent change that makes this employee a project owner locks
-- the employee row FOR SHARE (project_owner_guard), so one waits for the
-- other; this BEFORE trigger runs with the row locked and checks in a new
-- statement. REPEATABLE READ is refused.
CREATE FUNCTION "chronexa_employee_project_owner_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'active' AND NEW.status IS DISTINCT FROM 'active' THEN
    IF current_setting('transaction_isolation') = 'repeatable read' THEN
      RAISE EXCEPTION 'Employees cannot be deactivated in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
        USING ERRCODE = 'feature_not_supported';
    END IF;
    IF EXISTS (
      SELECT 1 FROM "project" p
       WHERE p.owner_user_id = NEW.user_id AND p.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Transfer this employee''s projects to an active owner first'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "employee_project_owner_guard"
  BEFORE UPDATE ON "employee"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_employee_project_owner_guard"();
--> statement-breakpoint
-- ---------------------------------------------------------------- ownership
-- At commit (C3, no exception): for every open task of a non-archived
-- project, the owner and every current assignee are eligible. Fired by task
-- and task assignment changes, project owner changes, team removals and
-- employee status changes. Being at commit, the services may change a project
-- owner or remove a team member and transfer tasks in the same transaction in
-- either order.
--
-- One advisory lock for all ownership checks, then a new snapshot (the 0006
-- pattern). A single lock rather than one per project: a transaction's
-- deferred checks may touch several projects, and per-project locks taken in
-- different orders by two committing transactions could deadlock. The lock is
-- held only from the first deferred check to the end of the commit.
-- REPEATABLE READ is refused.
CREATE FUNCTION "chronexa_task_ownership_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  projects uuid[];
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Task ownership cannot be checked in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('chronexa:task-ownership', 0));
  IF TG_TABLE_NAME = 'employee' THEN
    SELECT array_agg(DISTINCT x.project_id) INTO projects FROM (
      SELECT t.project_id FROM "task" t
       WHERE t.owner_user_id = NEW.user_id AND t.status_category IN ('open', 'on_hold')
      UNION
      SELECT a.project_id FROM "task_assignment" a
       WHERE a.user_id = NEW.user_id AND a.removed_at IS NULL
    ) x;
  ELSIF TG_TABLE_NAME = 'project' THEN
    projects := ARRAY[NEW.id];
  ELSE
    projects := ARRAY[NEW.project_id];
  END IF;
  IF projects IS NULL THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "task" t JOIN "project" p ON p.id = t.project_id
     WHERE t.project_id = ANY(projects) AND p.archived_at IS NULL
       AND t.status_category IN ('open', 'on_hold')
       AND NOT "chronexa_task_owner_eligible"(t.project_id, t.owner_user_id)
  ) THEN
    RAISE EXCEPTION 'Every open task needs an owner who is an active project owner or team member'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "task_assignment" a
      JOIN "task" t ON t.id = a.task_id
      JOIN "project" p ON p.id = a.project_id
     WHERE a.project_id = ANY(projects) AND p.archived_at IS NULL
       AND a.removed_at IS NULL
       AND t.status_category IN ('open', 'on_hold')
       AND NOT "chronexa_task_owner_eligible"(a.project_id, a.user_id)
  ) THEN
    RAISE EXCEPTION 'Every assignee of an open task must be an active project owner or team member'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "task_ownership_check"
  AFTER INSERT OR UPDATE ON "task"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_ownership_check"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "task_assignment_ownership_check"
  AFTER INSERT OR UPDATE ON "task_assignment"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_task_ownership_check"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "project_task_ownership_check"
  AFTER UPDATE ON "project"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id)
  EXECUTE FUNCTION "chronexa_task_ownership_check"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "project_assignment_task_ownership_check"
  AFTER UPDATE ON "project_assignment"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL)
  EXECUTE FUNCTION "chronexa_task_ownership_check"();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "employee_task_ownership_check"
  AFTER UPDATE ON "employee"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION "chronexa_task_ownership_check"();
--> statement-breakpoint
-- ---------------------------------------------------------------- truncate
CREATE TRIGGER "task_status_no_truncate"
  BEFORE TRUNCATE ON "task_status"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "milestone_no_truncate"
  BEFORE TRUNCATE ON "milestone"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "task_no_truncate"
  BEFORE TRUNCATE ON "task"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "task_assignment_no_truncate"
  BEFORE TRUNCATE ON "task_assignment"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "task_dependency_no_truncate"
  BEFORE TRUNCATE ON "task_dependency"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "task_status_change_no_truncate"
  BEFORE TRUNCATE ON "task_status_change"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
-- Default task statuses (configuration, not customer data). One statement,
-- so the deferred set check sees all six at commit. Must match
-- DEFAULT_TASK_STATUSES in server/modules/tasks/constants.ts (checked by a
-- test; the test reset re-inserts them from there).
INSERT INTO "task_status" ("label", "category", "color", "sort_order", "is_default") VALUES
  ('To Do', 'open', 'gray', 10, true),
  ('In Progress', 'open', 'blue', 20, false),
  ('In Review', 'open', 'purple', 30, false),
  ('Blocked', 'on_hold', 'amber', 40, false),
  ('Done', 'completed', 'green', 50, false),
  ('Cancelled', 'cancelled', 'red', 60, false);
