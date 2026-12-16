-- Project Management (additive). Creates configurable project statuses,
-- projects, employee assignments, Zoho application selections, status
-- history, pricing terms and external links, with integrity triggers and the
-- six default statuses. No existing table, column or row is changed; the
-- only addition on an existing table is the new trigger "client_project_guard"
-- on "client" (no client archive while open projects exist).
--
-- Project codes: PRJ- followed by at least five digits from project_code_seq
-- (99999 → PRJ-99999, 100000 → PRJ-100000; lpad alone would truncate). The
-- function is created right after the sequence and before CREATE TABLE
-- "project", whose "code" default calls it.
--
-- Custom SQL added by hand to the generated file: this header, the function
-- below, and everything after the last generated index. Triggers and data
-- are not part of the Drizzle snapshot, so meta/0007_snapshot.json and the
-- journal stay exactly as generated.
--
-- Lock order used by the services and by these triggers (docs/DATABASE.md):
--   actor rows (lockActor) → client → project → status / employee rows.
-- Triggers lock the client, then the project, FOR SHARE, so a concurrent
-- client archive (row lock on client) or project archive (row lock on
-- project) and a child-row change serialise instead of both passing.
CREATE TYPE "public"."project_pricing_model" AS ENUM('fixed', 'hourly', 'task_based', 'monthly', 'free', 'internal', 'non_billable');--> statement-breakpoint
CREATE TYPE "public"."project_priority" AS ENUM('low', 'medium', 'high', 'urgent');--> statement-breakpoint
CREATE TYPE "public"."project_status_category" AS ENUM('open', 'on_hold', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."record_visibility" AS ENUM('internal', 'client_visible');--> statement-breakpoint
CREATE SEQUENCE "public"."project_code_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE FUNCTION "chronexa_next_project_code"() RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n bigint;
BEGIN
  n := nextval('public.project_code_seq');
  RETURN 'PRJ-' || lpad(n::text, greatest(5, length(n::text)), '0');
END;
$$;
--> statement-breakpoint
CREATE TABLE "project" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(20) DEFAULT chronexa_next_project_code() NOT NULL,
	"name" varchar(200) NOT NULL,
	"client_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"status_id" uuid NOT NULL,
	"status_category" "project_status_category" NOT NULL,
	"priority" "project_priority" DEFAULT 'medium' NOT NULL,
	"description" text,
	"client_notes" text,
	"internal_notes" text,
	"marketplace_id" uuid,
	"marketplace_category" varchar(40) DEFAULT 'marketplace' NOT NULL,
	"planned_start_date" date,
	"deadline" date,
	"actual_completion_date" date,
	"completed_at" timestamp with time zone,
	"completed_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancellation_reason" varchar(1000),
	"archived_at" timestamp with time zone,
	"archived_by" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_code_unique" UNIQUE("code"),
	CONSTRAINT "project_code_format_ck" CHECK ("project"."code" ~ '^PRJ-[0-9]{5,}$'),
	CONSTRAINT "project_name_not_blank_ck" CHECK (length(trim("project"."name")) > 0),
	CONSTRAINT "project_marketplace_category_ck" CHECK ("project"."marketplace_category" = 'marketplace'),
	CONSTRAINT "project_dates_ck" CHECK ("project"."deadline" is null or "project"."planned_start_date" is null or "project"."deadline" >= "project"."planned_start_date"),
	CONSTRAINT "project_completed_ck" CHECK (("project"."status_category" = 'completed') = ("project"."completed_at" is not null) and ("project"."status_category" = 'completed') = ("project"."actual_completion_date" is not null)),
	CONSTRAINT "project_cancelled_ck" CHECK (("project"."status_category" = 'cancelled') = ("project"."cancelled_at" is not null) and ("project"."cancellation_reason" is null or "project"."status_category" = 'cancelled')),
	CONSTRAINT "project_archived_closed_ck" CHECK ("project"."archived_at" is null or "project"."status_category" in ('completed', 'cancelled')),
	CONSTRAINT "project_description_length_ck" CHECK ("project"."description" is null or length("project"."description") <= 20000),
	CONSTRAINT "project_client_notes_length_ck" CHECK ("project"."client_notes" is null or length("project"."client_notes") <= 10000),
	CONSTRAINT "project_internal_notes_length_ck" CHECK ("project"."internal_notes" is null or length("project"."internal_notes") <= 10000),
	CONSTRAINT "project_cancellation_reason_not_blank_ck" CHECK ("project"."cancellation_reason" is null or length(trim("project"."cancellation_reason")) > 0),
	CONSTRAINT "project_version_ck" CHECK ("project"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_assignment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"assigned_by" uuid,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "project_assignment_removed_ck" CHECK ("project_assignment"."removed_at" is null or "project_assignment"."removed_at" >= "project_assignment"."assigned_at")
);
--> statement-breakpoint
CREATE TABLE "project_link" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"title" varchar(200) NOT NULL,
	"url" varchar(2048) NOT NULL,
	"visibility" "record_visibility" DEFAULT 'internal' NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_link_title_not_blank_ck" CHECK (length(trim("project_link"."title")) > 0),
	CONSTRAINT "project_link_url_format_ck" CHECK ("project_link"."url" ~* '^https?://[^[:space:]/?#@]+([/?#][^[:space:]]*)?$'),
	CONSTRAINT "project_link_version_ck" CHECK ("project_link"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_pricing" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"pricing_model" "project_pricing_model" NOT NULL,
	"currency_code" char(3) DEFAULT 'USD' NOT NULL,
	"agreed_amount" numeric(19, 4),
	"hourly_rate" numeric(19, 4),
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_pricing_currency_format_ck" CHECK ("project_pricing"."currency_code" ~ '^[A-Z]{3}$'),
	CONSTRAINT "project_pricing_amounts_positive_ck" CHECK (("project_pricing"."agreed_amount" is null or "project_pricing"."agreed_amount" > 0) and ("project_pricing"."hourly_rate" is null or "project_pricing"."hourly_rate" > 0)),
	CONSTRAINT "project_pricing_model_fields_ck" CHECK (case "project_pricing"."pricing_model"
        when 'fixed' then "project_pricing"."hourly_rate" is null
        when 'monthly' then "project_pricing"."hourly_rate" is null
        when 'hourly' then "project_pricing"."agreed_amount" is null
        else "project_pricing"."agreed_amount" is null and "project_pricing"."hourly_rate" is null
      end),
	CONSTRAINT "project_pricing_version_ck" CHECK ("project_pricing"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_status" (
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
	CONSTRAINT "project_status_id_category_uq" UNIQUE("id","category"),
	CONSTRAINT "project_status_label_not_blank_ck" CHECK (length(trim("project_status"."label")) > 0),
	CONSTRAINT "project_status_color_ck" CHECK ("project_status"."color" in ('gray', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'purple')),
	CONSTRAINT "project_status_sort_order_ck" CHECK ("project_status"."sort_order" between -100000 and 100000),
	CONSTRAINT "project_status_default_active_ck" CHECK (not "project_status"."is_default" or ("project_status"."is_active" and "project_status"."category" = 'open')),
	CONSTRAINT "project_status_version_ck" CHECK ("project_status"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_status_change" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"from_status_id" uuid,
	"from_category" "project_status_category",
	"to_status_id" uuid NOT NULL,
	"to_category" "project_status_category" NOT NULL,
	"actual_completion_date" date,
	"completed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancellation_reason" varchar(1000),
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_status_change_from_ck" CHECK (("project_status_change"."from_status_id" is null) = ("project_status_change"."from_category" is null))
);
--> statement-breakpoint
CREATE TABLE "project_zoho_application" (
	"project_id" uuid NOT NULL,
	"reference_item_id" uuid NOT NULL,
	"category" varchar(40) DEFAULT 'zoho_application' NOT NULL,
	"added_by" uuid,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_zoho_application_pk" PRIMARY KEY("project_id","reference_item_id"),
	CONSTRAINT "project_zoho_application_category_ck" CHECK ("project_zoho_application"."category" = 'zoho_application')
);
--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_client_id_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."client"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_owner_user_id_employee_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_completed_by_user_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_cancelled_by_user_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_archived_by_user_id_fk" FOREIGN KEY ("archived_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_status_fk" FOREIGN KEY ("status_id","status_category") REFERENCES "public"."project_status"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_marketplace_fk" FOREIGN KEY ("marketplace_id","marketplace_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignment" ADD CONSTRAINT "project_assignment_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignment" ADD CONSTRAINT "project_assignment_user_id_employee_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignment" ADD CONSTRAINT "project_assignment_assigned_by_user_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignment" ADD CONSTRAINT "project_assignment_removed_by_user_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_link" ADD CONSTRAINT "project_link_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_link" ADD CONSTRAINT "project_link_removed_by_user_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_link" ADD CONSTRAINT "project_link_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_link" ADD CONSTRAINT "project_link_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_pricing" ADD CONSTRAINT "project_pricing_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_pricing" ADD CONSTRAINT "project_pricing_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_pricing" ADD CONSTRAINT "project_pricing_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_status" ADD CONSTRAINT "project_status_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_status" ADD CONSTRAINT "project_status_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_status_change" ADD CONSTRAINT "project_status_change_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_status_change" ADD CONSTRAINT "project_status_change_from_status_id_project_status_id_fk" FOREIGN KEY ("from_status_id") REFERENCES "public"."project_status"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_status_change" ADD CONSTRAINT "project_status_change_to_status_id_project_status_id_fk" FOREIGN KEY ("to_status_id") REFERENCES "public"."project_status"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_status_change" ADD CONSTRAINT "project_status_change_changed_by_user_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_zoho_application" ADD CONSTRAINT "project_zoho_application_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_zoho_application" ADD CONSTRAINT "project_zoho_application_added_by_user_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_zoho_application" ADD CONSTRAINT "project_zoho_application_item_fk" FOREIGN KEY ("reference_item_id","category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_client_idx" ON "project" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "project_client_name_lower_idx" ON "project" USING btree ("client_id",lower("name"));--> statement-breakpoint
CREATE INDEX "project_owner_idx" ON "project" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "project_status_idx" ON "project" USING btree ("status_id");--> statement-breakpoint
CREATE INDEX "project_archived_idx" ON "project" USING btree ("archived_at");--> statement-breakpoint
CREATE INDEX "project_deadline_idx" ON "project" USING btree ("deadline");--> statement-breakpoint
CREATE INDEX "project_created_idx" ON "project" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "project_marketplace_idx" ON "project" USING btree ("marketplace_id");--> statement-breakpoint
CREATE INDEX "project_open_client_idx" ON "project" USING btree ("client_id") WHERE "project"."status_category" in ('open', 'on_hold') and "project"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "project_assignment_current_uq" ON "project_assignment" USING btree ("project_id","user_id") WHERE "project_assignment"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "project_assignment_user_current_idx" ON "project_assignment" USING btree ("user_id","project_id") WHERE "project_assignment"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "project_assignment_project_idx" ON "project_assignment" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "project_link_project_idx" ON "project_link" USING btree ("project_id","removed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "project_status_label_lower_uq" ON "project_status" USING btree (lower("label"));--> statement-breakpoint
CREATE UNIQUE INDEX "project_status_default_uq" ON "project_status" USING btree ("is_default") WHERE "project_status"."is_default";--> statement-breakpoint
CREATE INDEX "project_status_sort_idx" ON "project_status" USING btree ("sort_order");--> statement-breakpoint
CREATE INDEX "project_status_change_project_idx" ON "project_status_change" USING btree ("project_id","changed_at");--> statement-breakpoint
CREATE INDEX "project_zoho_application_item_idx" ON "project_zoho_application" USING btree ("reference_item_id");

--> statement-breakpoint
-- The sequence belongs to project.code: never shared, and TRUNCATE ...
-- RESTART IDENTITY (test resets only) restarts it.
ALTER SEQUENCE "public"."project_code_seq" OWNED BY "public"."project"."code";
--> statement-breakpoint
-- ---------------------------------------------------------------- statuses
-- Statuses are never deleted; id, category and created_at never change, so
-- a status keeps its business meaning for every project and history row.
CREATE FUNCTION "chronexa_project_status_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Project statuses cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.category <> OLD.category OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'A project status category cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_status_guard"
  BEFORE UPDATE OR DELETE ON "project_status"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_status_guard"();
--> statement-breakpoint
-- At commit: every category keeps at least one active status, and exactly
-- one default status exists (a row check keeps it active and open; a unique
-- index allows at most one). Same concurrency reasoning as migration 0006:
-- a transaction-scoped advisory lock, then a new READ COMMITTED snapshot,
-- so two concurrent deactivations of the last two active statuses of a
-- category cannot both pass. SERIALIZABLE aborts one of them (40001);
-- REPEATABLE READ cannot be made safe and is refused.
CREATE FUNCTION "chronexa_project_status_set_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  missing integer;
  defaults integer;
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'Project statuses cannot be changed in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('chronexa:project-statuses', 0));
  SELECT count(*) INTO missing
    FROM unnest(enum_range(NULL::"project_status_category")) AS c(category)
   WHERE NOT EXISTS (
     SELECT 1 FROM "project_status" s WHERE s.category = c.category AND s.is_active
   );
  IF missing > 0 THEN
    RAISE EXCEPTION 'Every status category needs at least one active status'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO defaults FROM "project_status" WHERE is_default;
  IF defaults <> 1 THEN
    RAISE EXCEPTION 'Exactly one default project status is required'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "project_status_set_check"
  AFTER INSERT OR UPDATE ON "project_status"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_status_set_check"();
--> statement-breakpoint
-- ---------------------------------------------------------------- projects
-- Projects are never deleted. id, code, client_id and created_at never
-- change. The client is locked FOR SHARE (a concurrent client deactivation
-- or archive waits, or is seen after it commits):
-- * projects of an archived client are read-only (restore the client first);
-- * a new project needs an active client;
-- * reopening (completed/cancelled → open/on_hold) needs an active client;
-- * an archived project is read-only until an update clears archived_at;
-- * a closed project cannot move to another closed status (completed ↔
--   cancelled, or between two statuses of one closed category): reopen it
--   first, so cancellation and reopening permissions cannot be bypassed;
-- * a newly chosen status must be active; the status row is locked FOR
--   SHARE, so a concurrent deactivation waits or is seen.
CREATE FUNCTION "chronexa_project_guard"() RETURNS trigger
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
CREATE TRIGGER "project_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "project"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_guard"();
--> statement-breakpoint
-- Status history, written only here (SECURITY DEFINER: the runtime role has
-- no INSERT privilege on project_status_change, so history cannot be
-- forged). One row on creation and one per status change, with category
-- snapshots and the closed side's completion / cancellation values.
CREATE FUNCTION "chronexa_project_status_history"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  h_completion date;
  h_completed timestamptz;
  h_cancelled timestamptz;
  h_reason varchar(1000);
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status_id = OLD.status_id THEN
    RETURN NULL;
  END IF;
  IF NEW.status_category IN ('completed', 'cancelled') THEN
    h_completion := NEW.actual_completion_date;
    h_completed := NEW.completed_at;
    h_cancelled := NEW.cancelled_at;
    h_reason := NEW.cancellation_reason;
  ELSIF TG_OP = 'UPDATE' AND OLD.status_category IN ('completed', 'cancelled') THEN
    -- Reopening: keep the values that the reopening clears.
    h_completion := OLD.actual_completion_date;
    h_completed := OLD.completed_at;
    h_cancelled := OLD.cancelled_at;
    h_reason := OLD.cancellation_reason;
  END IF;
  IF TG_OP = 'INSERT' THEN
    INSERT INTO "project_status_change" (
      "project_id", "to_status_id", "to_category",
      "actual_completion_date", "completed_at", "cancelled_at", "cancellation_reason",
      "changed_by"
    ) VALUES (
      NEW.id, NEW.status_id, NEW.status_category,
      h_completion, h_completed, h_cancelled, h_reason,
      COALESCE(NEW.updated_by, NEW.created_by)
    );
  ELSE
    INSERT INTO "project_status_change" (
      "project_id", "from_status_id", "from_category", "to_status_id", "to_category",
      "actual_completion_date", "completed_at", "cancelled_at", "cancellation_reason",
      "changed_by"
    ) VALUES (
      NEW.id, OLD.status_id, OLD.status_category, NEW.status_id, NEW.status_category,
      h_completion, h_completed, h_cancelled, h_reason,
      NEW.updated_by
    );
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_status_history"
  AFTER INSERT OR UPDATE ON "project"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_status_history"();
--> statement-breakpoint
-- History is append-only.
CREATE FUNCTION "chronexa_project_status_change_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Project status history cannot be changed or deleted'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_status_change_guard"
  BEFORE UPDATE OR DELETE ON "project_status_change"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_status_change_guard"();
--> statement-breakpoint
-- ---------------------------------------------------------------- children
-- Assignments, pricing, links and Zoho application selections follow their
-- project: they never move to another project, and they cannot change while
-- the project or its client is archived. Lock order: client, then project
-- (FOR SHARE), the same as the services and chronexa_project_guard. Only
-- project_zoho_application rows may be deleted (an association; the
-- reference item stays).
CREATE FUNCTION "chronexa_project_child_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pid uuid;
  cid uuid;
  c_archived timestamptz;
  p_archived timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME <> 'project_zoho_application' THEN
      RAISE EXCEPTION 'Project records cannot be deleted'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    pid := OLD.project_id;
  ELSE
    IF TG_OP = 'UPDATE' AND NEW.project_id <> OLD.project_id THEN
      RAISE EXCEPTION 'Project records cannot move to another project'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    pid := NEW.project_id;
  END IF;
  -- client_id never changes, so reading it without a lock is safe.
  SELECT p.client_id INTO cid FROM "project" p WHERE p.id = pid;
  SELECT c.archived_at INTO c_archived FROM "client" c WHERE c.id = cid FOR SHARE;
  IF c_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Projects of an archived client are read-only; restore the client first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.archived_at INTO p_archived FROM "project" p WHERE p.id = pid FOR SHARE;
  IF p_archived IS NOT NULL THEN
    RAISE EXCEPTION 'An archived project is read-only; restore it first'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_assignment_child_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "project_assignment"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_child_guard"();
--> statement-breakpoint
CREATE TRIGGER "project_pricing_child_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "project_pricing"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_child_guard"();
--> statement-breakpoint
CREATE TRIGGER "project_link_child_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "project_link"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_child_guard"();
--> statement-breakpoint
CREATE TRIGGER "project_zoho_application_child_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "project_zoho_application"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_child_guard"();
--> statement-breakpoint
-- Assignment periods: a new assignment needs an active employee (the
-- employee row is locked FOR SHARE, so a concurrent deactivation waits or is
-- seen) and starts unremoved. Afterwards only the removal may be recorded,
-- once; nothing else changes.
CREATE FUNCTION "chronexa_project_assignment_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  e_status "employee_status";
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.removed_at IS NOT NULL OR NEW.removed_by IS NOT NULL THEN
      RAISE EXCEPTION 'A new assignment cannot start removed'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT e.status INTO e_status FROM "employee" e WHERE e.user_id = NEW.user_id FOR SHARE;
    IF e_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'Only active employees can be assigned to projects'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.removed_at IS NOT NULL THEN
    RAISE EXCEPTION 'A removed assignment cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id
     OR NEW.assigned_at <> OLD.assigned_at
     OR NEW.assigned_by IS DISTINCT FROM OLD.assigned_by THEN
    RAISE EXCEPTION 'Only the removal of an assignment can be recorded'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_assignment_guard"
  BEFORE INSERT OR UPDATE ON "project_assignment"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_assignment_guard"();
--> statement-breakpoint
-- ---------------------------------------------------------------- clients
-- A client with open projects (open or on_hold category, not archived)
-- cannot be archived. New trigger on "client"; migration 0005's guard is
-- unchanged. Concurrency: project inserts and reopenings lock the client row
-- FOR SHARE, which conflicts with this UPDATE's row lock. Under READ
-- COMMITTED the query below takes a new snapshot after the lock is granted,
-- so it sees a project committed while the archive waited. SERIALIZABLE
-- aborts one side (40001). REPEATABLE READ keeps an old snapshot and could
-- miss such a project, so archiving is refused at that level.
CREATE FUNCTION "chronexa_client_project_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL THEN
    IF current_setting('transaction_isolation') = 'repeatable read' THEN
      RAISE EXCEPTION 'Clients cannot be archived in a REPEATABLE READ transaction; use READ COMMITTED or SERIALIZABLE'
        USING ERRCODE = 'feature_not_supported';
    END IF;
    IF EXISTS (
      SELECT 1 FROM "project" p
       WHERE p.client_id = NEW.id
         AND p.status_category IN ('open', 'on_hold')
         AND p.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'A client with open projects cannot be archived'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "client_project_guard"
  BEFORE UPDATE ON "client"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_client_project_guard"();
--> statement-breakpoint
-- ---------------------------------------------------------------- truncate
CREATE TRIGGER "project_status_no_truncate"
  BEFORE TRUNCATE ON "project_status"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_no_truncate"
  BEFORE TRUNCATE ON "project"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_assignment_no_truncate"
  BEFORE TRUNCATE ON "project_assignment"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_zoho_application_no_truncate"
  BEFORE TRUNCATE ON "project_zoho_application"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_status_change_no_truncate"
  BEFORE TRUNCATE ON "project_status_change"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_pricing_no_truncate"
  BEFORE TRUNCATE ON "project_pricing"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_link_no_truncate"
  BEFORE TRUNCATE ON "project_link"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
--> statement-breakpoint
-- Default statuses (configuration, not customer data). One statement, so
-- the deferred set check sees all six at commit. Must match
-- DEFAULT_PROJECT_STATUSES in server/modules/projects/constants.ts (checked
-- by a test; the test reset re-inserts them from there).
INSERT INTO "project_status" ("label", "category", "color", "sort_order", "is_default") VALUES
  ('Not Started', 'open', 'gray', 10, true),
  ('In Progress', 'open', 'blue', 20, false),
  ('Under Review', 'open', 'purple', 30, false),
  ('On Hold', 'on_hold', 'amber', 40, false),
  ('Completed', 'completed', 'green', 50, false),
  ('Cancelled', 'cancelled', 'red', 60, false);
