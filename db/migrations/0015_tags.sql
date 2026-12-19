CREATE TYPE "public"."tag_commission_cause" AS ENUM('tagged', 'corrected', 'undone', 'disassociated');--> statement-breakpoint
CREATE TYPE "public"."tag_commission_kind" AS ENUM('commission', 'reversal');--> statement-breakpoint
CREATE TYPE "public"."tag_status" AS ENUM('pending', 'tagged', 'tagged_before', 'rejected', 'disassociated');--> statement-breakpoint
CREATE TABLE "tag" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid,
	"customer_email" varchar(254) NOT NULL,
	"zoho_application_id" uuid NOT NULL,
	"zoho_application_category" varchar(40) DEFAULT 'zoho_application' NOT NULL,
	"status" "tag_status" DEFAULT 'pending' NOT NULL,
	"requested_on" date NOT NULL,
	"status_date" date NOT NULL,
	"status_reason" varchar(500),
	"notes" varchar(2000),
	"client_request_id" uuid NOT NULL,
	"request_hash" varchar(64) NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tag_category_ck" CHECK ("tag"."zoho_application_category" = 'zoho_application'),
	CONSTRAINT "tag_email_ck" CHECK ("tag"."customer_email" = lower(trim("tag"."customer_email")) and "tag"."customer_email" ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
	CONSTRAINT "tag_dates_ck" CHECK ("tag"."status" = 'pending' or "tag"."status_date" >= "tag"."requested_on"),
	CONSTRAINT "tag_reason_ck" CHECK (("tag"."status" not in ('rejected', 'disassociated') or "tag"."status_reason" is not null)
        and ("tag"."status_reason" is null or length(trim("tag"."status_reason")) > 0)),
	CONSTRAINT "tag_notes_ck" CHECK ("tag"."notes" is null or length(trim("tag"."notes")) > 0),
	CONSTRAINT "tag_request_hash_ck" CHECK ("tag"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "tag_version_ck" CHECK ("tag"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "tag_commission" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tag_id" uuid NOT NULL,
	"kind" "tag_commission_kind" NOT NULL,
	"cause" "tag_commission_cause" NOT NULL,
	"rule_id" uuid NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"entry_date" date NOT NULL,
	"reverses_id" uuid,
	"replaces_id" uuid,
	"reason" varchar(500),
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tag_commission_reverses_uq" UNIQUE("reverses_id"),
	CONSTRAINT "tag_commission_replaces_uq" UNIQUE("replaces_id"),
	CONSTRAINT "tag_commission_kind_ck" CHECK (case "tag_commission"."kind"
        when 'commission' then "tag_commission"."amount" >= 0 and "tag_commission"."reverses_id" is null and "tag_commission"."reason" is null
          and "tag_commission"."cause" in ('tagged', 'corrected')
          and ("tag_commission"."cause" = 'corrected') = ("tag_commission"."replaces_id" is not null)
        else "tag_commission"."amount" <= 0 and "tag_commission"."reverses_id" is not null and "tag_commission"."replaces_id" is null
          and "tag_commission"."cause" <> 'tagged'
          and "tag_commission"."reason" is not null and length(trim("tag_commission"."reason")) > 0
      end),
	CONSTRAINT "tag_commission_cents_ck" CHECK ("tag_commission"."amount" = round("tag_commission"."amount", 2))
);
--> statement-breakpoint
CREATE TABLE "tag_commission_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"zoho_application_id" uuid,
	"zoho_application_category" varchar(40) DEFAULT 'zoho_application' NOT NULL,
	"amount" numeric(19, 4),
	"effective_from" date NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" varchar(500),
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tag_commission_rule_category_ck" CHECK ("tag_commission_rule"."zoho_application_category" = 'zoho_application'),
	CONSTRAINT "tag_commission_rule_amount_ck" CHECK ("tag_commission_rule"."amount" is null or ("tag_commission_rule"."amount" >= 0 and "tag_commission_rule"."amount" = round("tag_commission_rule"."amount", 2))),
	CONSTRAINT "tag_commission_rule_void_ck" CHECK (("tag_commission_rule"."voided_at" is null) = ("tag_commission_rule"."void_reason" is null) and ("tag_commission_rule"."void_reason" is null or length(trim("tag_commission_rule"."void_reason")) > 0)),
	CONSTRAINT "tag_commission_rule_version_ck" CHECK ("tag_commission_rule"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "tag_commission_share" (
	"commission_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	CONSTRAINT "tag_commission_share_pk" PRIMARY KEY("commission_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "tag_developer" (
	"tag_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "tag_developer_pk" PRIMARY KEY("tag_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "tag_status_change" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tag_id" uuid NOT NULL,
	"from_status" "tag_status",
	"to_status" "tag_status" NOT NULL,
	"effective_on" date NOT NULL,
	"reason" varchar(500),
	"changed_by" uuid,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tag" ADD CONSTRAINT "tag_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag" ADD CONSTRAINT "tag_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag" ADD CONSTRAINT "tag_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag" ADD CONSTRAINT "tag_task_fk" FOREIGN KEY ("project_id","task_id") REFERENCES "public"."task"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag" ADD CONSTRAINT "tag_zoho_application_fk" FOREIGN KEY ("zoho_application_id","zoho_application_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission" ADD CONSTRAINT "tag_commission_tag_id_tag_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."tag"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission" ADD CONSTRAINT "tag_commission_rule_id_tag_commission_rule_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."tag_commission_rule"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission" ADD CONSTRAINT "tag_commission_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission" ADD CONSTRAINT "tag_commission_reverses_fk" FOREIGN KEY ("reverses_id") REFERENCES "public"."tag_commission"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission" ADD CONSTRAINT "tag_commission_replaces_fk" FOREIGN KEY ("replaces_id") REFERENCES "public"."tag_commission"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission_rule" ADD CONSTRAINT "tag_commission_rule_voided_by_user_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission_rule" ADD CONSTRAINT "tag_commission_rule_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission_rule" ADD CONSTRAINT "tag_commission_rule_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission_rule" ADD CONSTRAINT "tag_commission_rule_zoho_application_fk" FOREIGN KEY ("zoho_application_id","zoho_application_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission_share" ADD CONSTRAINT "tag_commission_share_commission_id_tag_commission_id_fk" FOREIGN KEY ("commission_id") REFERENCES "public"."tag_commission"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_commission_share" ADD CONSTRAINT "tag_commission_share_user_id_employee_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_developer" ADD CONSTRAINT "tag_developer_tag_id_tag_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."tag"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_developer" ADD CONSTRAINT "tag_developer_user_id_employee_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_status_change" ADD CONSTRAINT "tag_status_change_tag_id_tag_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."tag"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_status_change" ADD CONSTRAINT "tag_status_change_changed_by_user_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tag_customer_tagged_uq" ON "tag" USING btree ("customer_email","zoho_application_id") WHERE "tag"."status" = 'tagged';--> statement-breakpoint
CREATE UNIQUE INDEX "tag_project_pending_uq" ON "tag" USING btree ("project_id","customer_email","zoho_application_id") WHERE "tag"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "tag_request_uq" ON "tag" USING btree ("created_by","client_request_id");--> statement-breakpoint
CREATE INDEX "tag_project_status_idx" ON "tag" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "tag_customer_idx" ON "tag" USING btree ("customer_email","zoho_application_id");--> statement-breakpoint
CREATE INDEX "tag_requested_idx" ON "tag" USING btree ("requested_on");--> statement-breakpoint
CREATE INDEX "tag_task_idx" ON "tag" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "tag_commission_tag_idx" ON "tag_commission" USING btree ("tag_id");--> statement-breakpoint
CREATE INDEX "tag_commission_date_idx" ON "tag_commission" USING btree ("entry_date");--> statement-breakpoint
CREATE UNIQUE INDEX "tag_commission_rule_active_uq" ON "tag_commission_rule" USING btree (coalesce("zoho_application_id", '00000000-0000-0000-0000-000000000000'::uuid),"effective_from") WHERE "tag_commission_rule"."voided_at" is null;--> statement-breakpoint
CREATE INDEX "tag_commission_share_user_idx" ON "tag_commission_share" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "tag_developer_user_idx" ON "tag_developer" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "tag_status_change_tag_idx" ON "tag_status_change" USING btree ("tag_id","changed_at");
--> statement-breakpoint
-- ---------------------------------------------------------------- guards
-- Zoho tags and commissions (ZT2). Custom SQL, hand-written; everything
-- above this line was generated by drizzle-kit from
-- server/modules/tags/schema.ts.
--
-- Messages are matched exactly by server/modules/tags/constants.ts
-- (TAG_DB_MESSAGES) and contain no record values.
--
-- Lock order inside the guards (the services take these locks first, so the
-- guards only re-acquire them): client FOR SHARE → project FOR SHARE → tag
-- FOR UPDATE → employee and team assignment FOR SHARE, or rate FOR SHARE.
-- Uses chronexa_company_timezone() and chronexa_time_written_here() from
-- migration 0013 and chronexa_lock_task_member() from 0009 (unchanged).

CREATE FUNCTION "chronexa_tag_no_truncate"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Tag and commission records cannot be truncated'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint

CREATE FUNCTION "chronexa_tag_require_read_committed"() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- The checks below read fresh rows after taking their locks; that needs a
  -- new snapshot per statement.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Tag records can only be changed in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
END;
$$;
--> statement-breakpoint

-- Refuses writes of an archived client or project. Locks client, then
-- project, FOR SHARE, so archiving waits for (or is waited on by) the write.
CREATE FUNCTION "chronexa_tag_project_writable"(pid uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  cid uuid;
  archived timestamptz;
BEGIN
  SELECT p.client_id INTO cid FROM "project" p WHERE p.id = pid;
  SELECT c.archived_at INTO archived FROM "client" c WHERE c.id = cid FOR SHARE;
  IF archived IS NOT NULL THEN
    RAISE EXCEPTION 'Tags of an archived client are read-only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.archived_at INTO archived FROM "project" p WHERE p.id = pid FOR SHARE;
  IF archived IS NOT NULL THEN
    RAISE EXCEPTION 'Tags of an archived project are read-only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;
--> statement-breakpoint

-- The rate in force for an application on a date, or null: the latest row
-- (not voided) starting on or before it. A row without an amount retires the
-- rate from its date: an application then falls back to the global default,
-- and a retired global default means no rate. Zero is a rate. The services
-- use this same function, so there is one definition of the selection.
CREATE FUNCTION "chronexa_tag_rule_on"(app uuid, on_date date) RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    (SELECT CASE WHEN r.amount IS NOT NULL THEN r.id END
       FROM "tag_commission_rule" r
      WHERE r.zoho_application_id = app AND r.voided_at IS NULL AND r.effective_from <= on_date
      ORDER BY r.effective_from DESC LIMIT 1),
    (SELECT CASE WHEN r.amount IS NOT NULL THEN r.id END
       FROM "tag_commission_rule" r
      WHERE r.zoho_application_id IS NULL AND r.voided_at IS NULL AND r.effective_from <= on_date
      ORDER BY r.effective_from DESC LIMIT 1)
  );
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------- tag

CREATE FUNCTION "chronexa_tag_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  today date := (now() AT TIME ZONE "chronexa_company_timezone"())::date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Tag and commission records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM "chronexa_tag_require_read_committed"();
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 THEN
      RAISE EXCEPTION 'A tag record''s version must increase by exactly one'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> 'pending' OR NEW.status_reason IS NOT NULL THEN
      RAISE EXCEPTION 'A new tag must start as pending'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'A tag record''s version must increase by exactly one'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.id, NEW.project_id, NEW.created_by, NEW.created_at, NEW.client_request_id, NEW.request_hash)
       IS DISTINCT FROM
       (OLD.id, OLD.project_id, OLD.created_by, OLD.created_at, OLD.client_request_id, OLD.request_hash) THEN
      RAISE EXCEPTION 'The project and creation details of a tag never change'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF (OLD.status <> 'pending' OR NEW.status <> 'pending')
       AND (NEW.customer_email, NEW.zoho_application_id, NEW.requested_on)
           IS DISTINCT FROM (OLD.customer_email, OLD.zoho_application_id, OLD.requested_on) THEN
      RAISE EXCEPTION 'The customer, application and request date change only while a tag is pending'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Undoing a tagging reverses its commission before anything else changes:
    -- otherwise one transaction could move the commission to other details.
    IF OLD.status = 'pending' AND EXISTS (
      SELECT 1 FROM "tag_commission" c
       WHERE c.tag_id = OLD.id AND c.kind = 'commission'
         AND NOT EXISTS (SELECT 1 FROM "tag_commission" v WHERE v.reverses_id = c.id)
    ) THEN
      RAISE EXCEPTION 'A tag, its commission and its developers do not match at commit'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = OLD.status THEN
      IF (NEW.status_date, NEW.status_reason) IS DISTINCT FROM (OLD.status_date, OLD.status_reason) THEN
        RAISE EXCEPTION 'A tag''s status date and reason change only with its status'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    ELSE
      IF NOT ((OLD.status = 'pending' AND NEW.status IN ('tagged', 'tagged_before', 'rejected'))
           OR (OLD.status = 'tagged' AND NEW.status IN ('disassociated', 'pending'))
           OR (OLD.status IN ('tagged_before', 'rejected') AND NEW.status = 'pending')) THEN
        RAISE EXCEPTION 'This tag status change is not allowed'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.status IN ('pending', 'rejected', 'disassociated') AND NEW.status_reason IS NULL THEN
        RAISE EXCEPTION 'This tag status change needs a reason'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.status = 'disassociated' AND NEW.status_date < OLD.status_date THEN
        RAISE EXCEPTION 'A tag cannot be disassociated before it was tagged'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  IF NEW.requested_on > today OR NEW.status_date > today THEN
    RAISE EXCEPTION 'A tag cannot be dated in the future'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM "chronexa_tag_project_writable"(NEW.project_id);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tag_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "tag"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_guard"();
--> statement-breakpoint

-- Status history, written only here (SECURITY DEFINER: the runtime role has
-- no INSERT privilege on tag_status_change, so history cannot be forged).
CREATE FUNCTION "chronexa_tag_status_history"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO "tag_status_change" ("tag_id", "to_status", "effective_on", "changed_by")
    VALUES (NEW.id, NEW.status, NEW.status_date, NEW.created_by);
  ELSIF NEW.status <> OLD.status THEN
    INSERT INTO "tag_status_change" ("tag_id", "from_status", "to_status", "effective_on", "reason", "changed_by")
    VALUES (NEW.id, OLD.status, NEW.status, NEW.status_date, NEW.status_reason, NEW.updated_by);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tag_status_history"
  AFTER INSERT OR UPDATE ON "tag"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_status_history"();
--> statement-breakpoint
CREATE FUNCTION "chronexa_tag_status_change_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Tag status history cannot be changed or deleted'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tag_status_change_guard"
  BEFORE UPDATE OR DELETE ON "tag_status_change"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_status_change_guard"();
--> statement-breakpoint

-- ---------------------------------------------------------------- developers

-- Rows are added and removed while the tag is pending, or while it is tagged
-- as part of a correction (the check at commit then requires them to equal
-- the shares of the commission in force). Afterwards they are history.
CREATE FUNCTION "chronexa_tag_developer_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tid uuid;
  pid uuid;
  st "tag_status";
BEGIN
  IF TG_OP = 'DELETE' THEN
    tid := OLD.tag_id;
  ELSE
    tid := NEW.tag_id;
  END IF;
  PERFORM "chronexa_tag_require_read_committed"();
  SELECT t.project_id INTO pid FROM "tag" t WHERE t.id = tid;
  PERFORM "chronexa_tag_project_writable"(pid);
  SELECT t.status INTO st FROM "tag" t WHERE t.id = tid FOR UPDATE;
  IF TG_OP = 'UPDATE' OR st NOT IN ('pending', 'tagged') THEN
    RAISE EXCEPTION 'The developers of a tag change only while it is pending or corrected'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tag_developer_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "tag_developer"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_developer_guard"();
--> statement-breakpoint

-- ---------------------------------------------------------------- rates

CREATE FUNCTION "chronexa_tag_commission_rule_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  void_cols text[] := ARRAY['voided_at', 'voided_by', 'void_reason', 'version', 'updated_by', 'updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Tag and commission records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM "chronexa_tag_require_read_committed"();
  IF (TG_OP = 'INSERT' AND NEW.version <> 1) OR (TG_OP = 'UPDATE' AND NEW.version <> OLD.version + 1) THEN
    RAISE EXCEPTION 'A tag record''s version must increase by exactly one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (TG_OP = 'INSERT' AND NEW.voided_at IS NOT NULL)
     OR (TG_OP = 'UPDATE' AND (OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL
         OR (to_jsonb(NEW) - void_cols) IS DISTINCT FROM (to_jsonb(OLD) - void_cols))) THEN
    RAISE EXCEPTION 'A commission rate cannot be changed, only voided'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tag_commission_rule_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "tag_commission_rule"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_commission_rule_guard"();
--> statement-breakpoint

-- ---------------------------------------------------------------- commissions

-- Insert only. The tag is locked FOR UPDATE, so the ledger of one tag is
-- written by one transaction at a time. The tag's status is changed first:
-- * a commission: the tag is tagged, dated on the tagged date, nothing is in
--   force; its amount is its rate's; the rate is the one in force on that
--   date (a replacement may keep the rate of the commission it replaces);
--   a replacement follows a "corrected" reversal of the same tag;
-- * a reversal: the exact negative of a commission of the same tag. Undone
--   and corrected ones keep the commission's date (the tag is pending or
--   tagged again); a disassociation has the tag's disassociation date.
CREATE FUNCTION "chronexa_tag_commission_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pid uuid;
  t record;
  o record;
  rate numeric;
  kept uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Tag and commission records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Recorded commissions cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM "chronexa_tag_require_read_committed"();
  SELECT g.project_id INTO pid FROM "tag" g WHERE g.id = NEW.tag_id;
  PERFORM "chronexa_tag_project_writable"(pid);
  SELECT g.status, g.status_date, g.zoho_application_id INTO t
    FROM "tag" g WHERE g.id = NEW.tag_id FOR UPDATE;

  IF NEW.kind = 'reversal' THEN
    SELECT c.tag_id, c.kind, c.amount, c.rule_id, c.entry_date INTO o
      FROM "tag_commission" c WHERE c.id = NEW.reverses_id;
    IF o.tag_id IS DISTINCT FROM NEW.tag_id OR o.kind IS DISTINCT FROM 'commission'
       OR NEW.amount IS DISTINCT FROM -o.amount OR NEW.rule_id IS DISTINCT FROM o.rule_id
       OR NOT coalesce(CASE NEW.cause
            WHEN 'corrected' THEN t.status = 'tagged' AND NEW.entry_date = o.entry_date
            WHEN 'undone' THEN t.status = 'pending' AND NEW.entry_date = o.entry_date
            WHEN 'disassociated' THEN t.status = 'disassociated' AND NEW.entry_date = t.status_date
          END, false) THEN
      RAISE EXCEPTION 'A reversal does not match its commission'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT r.amount INTO rate FROM "tag_commission_rule" r WHERE r.id = NEW.rule_id FOR SHARE;
  IF NEW.replaces_id IS NOT NULL THEN
    SELECT c.rule_id INTO kept FROM "tag_commission" c
      JOIN "tag_commission" v ON v.reverses_id = c.id AND v.cause = 'corrected'
     WHERE c.id = NEW.replaces_id AND c.tag_id = NEW.tag_id;
  END IF;
  IF t.status IS DISTINCT FROM 'tagged' OR NEW.entry_date IS DISTINCT FROM t.status_date
     OR rate IS DISTINCT FROM NEW.amount
     OR (NEW.replaces_id IS NOT NULL AND kept IS NULL)
     OR (NEW.rule_id IS DISTINCT FROM kept
         AND NEW.rule_id IS DISTINCT FROM "chronexa_tag_rule_on"(t.zoho_application_id, NEW.entry_date))
     -- One commission in force per tag.
     OR EXISTS (
       SELECT 1 FROM "tag_commission" c
        WHERE c.tag_id = NEW.tag_id AND c.kind = 'commission'
          AND NOT EXISTS (SELECT 1 FROM "tag_commission" v WHERE v.reverses_id = c.id))
     -- A corrected commission is followed by its linked replacement.
     OR (NEW.replaces_id IS NULL AND EXISTS (
       SELECT 1 FROM "tag_commission" v
        WHERE v.tag_id = NEW.tag_id AND v.cause = 'corrected' AND v.kind = 'reversal'
          AND NOT EXISTS (SELECT 1 FROM "tag_commission" c WHERE c.replaces_id = v.reverses_id))) THEN
    RAISE EXCEPTION 'A commission does not match its tag or rate'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tag_commission_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "tag_commission"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_commission_guard"();
--> statement-breakpoint

-- Insert only, in the transaction that recorded the commission (xmin).
-- Every developer of a commission is active and the project owner or a
-- current team member; a replacement may also keep the developers of the
-- commission it replaces, whatever their status now.
CREATE FUNCTION "chronexa_tag_commission_share_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Tag and commission records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT k.kind, k.replaces_id, k.xmin AS row_xmin, t.project_id INTO c
    FROM "tag_commission" k JOIN "tag" t ON t.id = k.tag_id
   WHERE k.id = NEW.commission_id;
  IF TG_OP = 'UPDATE' OR NOT coalesce("chronexa_time_written_here"(c.row_xmin), false) THEN
    RAISE EXCEPTION 'Recorded commissions cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF c.kind = 'commission'
     AND NOT EXISTS (SELECT 1 FROM "tag_commission_share" s
                      WHERE s.commission_id = c.replaces_id AND s.user_id = NEW.user_id) THEN
    IF NOT "chronexa_lock_task_member"(c.project_id, NEW.user_id) THEN
      RAISE EXCEPTION 'Every developer of a commission must be an active project owner or team member'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tag_commission_share_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "tag_commission_share"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_commission_share_guard"();
--> statement-breakpoint

-- At commit: the shares of a commission are its whole cents divided equally,
-- the remaining cents one each in employee id order (so they add up to it
-- exactly); the shares of a reversal are the negatives of its commission's.
CREATE FUNCTION "chronexa_tag_commission_shares_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cid uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  c record;
BEGIN
  SELECT k.kind, k.amount, k.reverses_id INTO c FROM "tag_commission" k WHERE k.id = cid;
  IF c.kind = 'commission' THEN
    IF NOT EXISTS (SELECT 1 FROM "tag_commission_share" s WHERE s.commission_id = cid)
       OR EXISTS (
         SELECT 1 FROM (
           SELECT s.amount, row_number() OVER (ORDER BY s.user_id) AS rn, count(*) OVER () AS n
             FROM "tag_commission_share" s WHERE s.commission_id = cid
         ) x
         WHERE x.amount * 100 <> div(c.amount * 100, x.n)
               + CASE WHEN x.rn <= mod(c.amount * 100, x.n) THEN 1 ELSE 0 END
       ) THEN
      RAISE EXCEPTION 'Commission shares must be an equal split of the commission'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (
    SELECT 1
      FROM (SELECT s.user_id, s.amount FROM "tag_commission_share" s WHERE s.commission_id = c.reverses_id) a
      FULL JOIN (SELECT s.user_id, s.amount FROM "tag_commission_share" s WHERE s.commission_id = cid) b
        ON b.user_id = a.user_id
     WHERE a.amount IS DISTINCT FROM -b.amount
  ) THEN
    RAISE EXCEPTION 'A reversal must mirror the shares of its commission'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "tag_commission_shares_check"
  AFTER INSERT ON "tag_commission" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_commission_shares_check"('id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "tag_commission_share_shares_check"
  AFTER INSERT ON "tag_commission_share" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_commission_shares_check"('commission_id');
--> statement-breakpoint

-- At commit: a tagged tag has exactly one commission in force, dated on the
-- tagged date, whose developers are the selected ones; any other tag has
-- none. Every corrected commission has its replacement. Writers of these rows
-- hold the tag FOR UPDATE, so two transactions cannot each pass on a stale
-- view.
CREATE FUNCTION "chronexa_tag_consistency_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tid uuid;
  t record;
  n integer;
  cid uuid;
  on_date date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    tid := (to_jsonb(OLD) ->> TG_ARGV[0])::uuid;
  ELSE
    tid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  END IF;
  SELECT g.status, g.status_date INTO t FROM "tag" g WHERE g.id = tid;
  SELECT count(*), min(c.id::text)::uuid, min(c.entry_date) INTO n, cid, on_date
    FROM "tag_commission" c
   WHERE c.tag_id = tid AND c.kind = 'commission'
     AND NOT EXISTS (SELECT 1 FROM "tag_commission" v WHERE v.reverses_id = c.id);
  IF n <> (CASE WHEN t.status = 'tagged' THEN 1 ELSE 0 END)
     OR (t.status = 'tagged' AND (
       on_date <> t.status_date
       OR EXISTS (
         SELECT 1
           FROM (SELECT d.user_id FROM "tag_developer" d WHERE d.tag_id = tid) d
           FULL JOIN (SELECT s.user_id FROM "tag_commission_share" s WHERE s.commission_id = cid) s
             ON s.user_id = d.user_id
          WHERE d.user_id IS NULL OR s.user_id IS NULL
       )))
     -- A correction always has its replacement, whatever the status is now.
     OR EXISTS (
       SELECT 1 FROM "tag_commission" v
        WHERE v.tag_id = tid AND v.kind = 'reversal' AND v.cause = 'corrected'
          AND NOT EXISTS (SELECT 1 FROM "tag_commission" c WHERE c.replaces_id = v.reverses_id)
     ) THEN
    RAISE EXCEPTION 'A tag, its commission and its developers do not match at commit'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "tag_consistency_check"
  AFTER INSERT OR UPDATE ON "tag" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_consistency_check"('id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "tag_developer_consistency_check"
  AFTER INSERT OR DELETE ON "tag_developer" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_consistency_check"('tag_id');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "tag_commission_consistency_check"
  AFTER INSERT ON "tag_commission" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "chronexa_tag_consistency_check"('tag_id');
--> statement-breakpoint

-- ---------------------------------------------------------------- truncate

CREATE TRIGGER "tag_no_truncate" BEFORE TRUNCATE ON "tag"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_tag_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "tag_status_change_no_truncate" BEFORE TRUNCATE ON "tag_status_change"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_tag_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "tag_developer_no_truncate" BEFORE TRUNCATE ON "tag_developer"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_tag_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "tag_commission_rule_no_truncate" BEFORE TRUNCATE ON "tag_commission_rule"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_tag_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "tag_commission_no_truncate" BEFORE TRUNCATE ON "tag_commission"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_tag_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "tag_commission_share_no_truncate" BEFORE TRUNCATE ON "tag_commission_share"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_tag_no_truncate"();
