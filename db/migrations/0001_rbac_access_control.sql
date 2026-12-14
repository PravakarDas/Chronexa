CREATE TYPE "public"."access_scope" AS ENUM('own', 'assigned', 'all');--> statement-breakpoint
CREATE TYPE "public"."employee_status" AS ENUM('active', 'inactive');--> statement-breakpoint
CREATE TABLE "employee" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"role_id" uuid NOT NULL,
	"status" "employee_status" DEFAULT 'active' NOT NULL,
	"is_protected" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_protected_active_ck" CHECK (not "employee"."is_protected" or "employee"."status" = 'active')
);
--> statement-breakpoint
CREATE TABLE "module_setting" (
	"module_key" varchar(64) PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "role" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" varchar(64) NOT NULL,
	"name" varchar(100) NOT NULL,
	"description" text,
	"is_protected" boolean DEFAULT false NOT NULL,
	"is_system" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"archived_at" timestamp with time zone,
	"archived_by" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_key_unique" UNIQUE("key"),
	CONSTRAINT "role_archived_inactive_ck" CHECK ("role"."archived_at" is null or "role"."is_active" = false),
	CONSTRAINT "role_key_format_ck" CHECK ("role"."key" ~ '^[a-z0-9][a-z0-9_-]*$'),
	CONSTRAINT "role_name_not_blank_ck" CHECK (length(trim("role"."name")) > 0)
);
--> statement-breakpoint
CREATE TABLE "role_permission" (
	"role_id" uuid NOT NULL,
	"permission_key" varchar(150) NOT NULL,
	"scope" "access_scope",
	"granted_by" uuid,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_permission_role_id_permission_key_pk" PRIMARY KEY("role_id","permission_key"),
	CONSTRAINT "role_permission_key_format_ck" CHECK ("role_permission"."permission_key" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$')
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" uuid,
	"actor_type" varchar(20) NOT NULL,
	"action" varchar(100) NOT NULL,
	"entity_type" varchar(50) NOT NULL,
	"entity_id" varchar(100),
	"before" jsonb,
	"after" jsonb,
	"context" jsonb DEFAULT '{}'::jsonb
);
--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_role_id_role_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."role"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "module_setting" ADD CONSTRAINT "module_setting_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role" ADD CONSTRAINT "role_archived_by_user_id_fk" FOREIGN KEY ("archived_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role" ADD CONSTRAINT "role_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role" ADD CONSTRAINT "role_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permission" ADD CONSTRAINT "role_permission_role_id_role_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."role"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permission" ADD CONSTRAINT "role_permission_granted_by_user_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "employee_role_idx" ON "employee" USING btree ("role_id");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_single_protected_uq" ON "employee" USING btree ("is_protected") WHERE "employee"."is_protected";--> statement-breakpoint
CREATE UNIQUE INDEX "role_name_lower_uq" ON "role" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "role_single_protected_uq" ON "role" USING btree ("is_protected") WHERE "role"."is_protected";--> statement-breakpoint
CREATE INDEX "audit_log_entity_idx" ON "audit_log" USING btree ("entity_type","entity_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_log_actor_idx" ON "audit_log" USING btree ("actor_user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_log_occurred_idx" ON "audit_log" USING btree ("occurred_at");--> statement-breakpoint
-- ---------------------------------------------------------------------------
-- Hand-written below this line: integrity triggers and seed roles.
-- Additive only. No existing table or row is modified.
-- ---------------------------------------------------------------------------
CREATE FUNCTION "chronexa_audit_log_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% rejected)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "audit_log_append_only"
  BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_audit_log_append_only"();
--> statement-breakpoint
-- The protected (Super Admin) role can never be changed or deleted, and no
-- other role can become protected.
CREATE FUNCTION "chronexa_role_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_protected THEN
      RAISE EXCEPTION 'The protected role cannot be deleted'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.is_protected OR NEW.is_protected THEN
    RAISE EXCEPTION 'The protected role cannot be modified'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Every employee must keep exactly one active role.
  IF (OLD.is_active AND NOT NEW.is_active)
     OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL) THEN
    IF EXISTS (SELECT 1 FROM "employee" e WHERE e.role_id = NEW.id) THEN
      RAISE EXCEPTION 'Role % still has employees assigned', NEW.id
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "role_guard"
  BEFORE UPDATE OR DELETE ON "role"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_role_guard"();
--> statement-breakpoint
-- The protected role has every permission implicitly; it stores no grants.
CREATE FUNCTION "chronexa_role_permission_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_role uuid;
BEGIN
  target_role := CASE WHEN TG_OP = 'DELETE' THEN OLD.role_id ELSE NEW.role_id END;
  IF EXISTS (SELECT 1 FROM "role" r WHERE r.id = target_role AND r.is_protected) THEN
    RAISE EXCEPTION 'Grants of the protected role cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "role_permission_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "role_permission"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_role_permission_guard"();
--> statement-breakpoint
-- Only the protected account may hold the protected role; the protected
-- account can never be reassigned, deactivated or removed; employees may only
-- be (re)assigned to active, non-archived roles.
CREATE FUNCTION "chronexa_employee_guard"() RETURNS trigger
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
    INTO r FROM "role" r2 WHERE r2.id = NEW.role_id;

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
--> statement-breakpoint
CREATE TRIGGER "employee_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "employee"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_employee_guard"();
--> statement-breakpoint
-- Seed roles. Presets only: names are never used for authorization, and the
-- admin can edit or archive every role except Super Admin.
-- Mirrors server/modules/access/defaults.ts (a test checks they match).
INSERT INTO "role" ("key", "name", "description", "is_protected", "is_system", "is_active") VALUES
  ('super_admin', 'Super Admin', 'Protected role with every permission. Held only by the original administrator account.', true, true, true),
  ('admin', 'Admin', 'Manages roles, employee role assignments, modules and the audit log.', false, true, true),
  ('manager', 'Manager', 'Views roles and employees, and their own audit entries.', false, true, true),
  ('developer', 'Developer', 'No administration access by default.', false, true, true)
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
INSERT INTO "role_permission" ("role_id", "permission_key", "scope")
SELECT r.id, v.permission_key, v.scope::"access_scope"
FROM (VALUES
  ('admin', 'roles.view', NULL),
  ('admin', 'roles.create', NULL),
  ('admin', 'roles.edit', NULL),
  ('admin', 'roles.archive', NULL),
  ('admin', 'employees.view', 'all'),
  ('admin', 'employees.assign_role', NULL),
  ('admin', 'modules.view', NULL),
  ('admin', 'modules.manage', NULL),
  ('admin', 'audit.view', 'all'),
  ('admin', 'audit.export', 'all'),
  ('manager', 'roles.view', NULL),
  ('manager', 'employees.view', 'all'),
  ('manager', 'audit.view', 'own')
) AS v(role_key, permission_key, scope)
JOIN "role" r ON r.key = v.role_key
ON CONFLICT DO NOTHING;
