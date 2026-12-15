-- Employee management (additive). Adds the "invited" employee status, the
-- professional profile columns, optimistic locking, and the staff invitation
-- table. The new enum value is not used in this migration (PostgreSQL forbids
-- using a value added in the same transaction).
ALTER TYPE "public"."employee_status" ADD VALUE 'invited';--> statement-breakpoint
CREATE TABLE "employee_invitation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_user_id" uuid NOT NULL,
	"email" varchar(255) NOT NULL,
	"token_hash" char(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"last_sent_at" timestamp with time zone,
	"last_send_failed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "employee_invitation_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "employee_invitation_closed_once_ck" CHECK ("employee_invitation"."consumed_at" is null or "employee_invitation"."revoked_at" is null),
	CONSTRAINT "employee_invitation_expiry_ck" CHECK ("employee_invitation"."expires_at" > "employee_invitation"."created_at"),
	CONSTRAINT "employee_invitation_hash_format_ck" CHECK ("employee_invitation"."token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "employee" ADD COLUMN "job_title" varchar(100);--> statement-breakpoint
ALTER TABLE "employee" ADD COLUMN "department" varchar(100);--> statement-breakpoint
ALTER TABLE "employee" ADD COLUMN "phone" varchar(40);--> statement-breakpoint
ALTER TABLE "employee" ADD COLUMN "employee_code" varchar(40);--> statement-breakpoint
ALTER TABLE "employee" ADD COLUMN "start_date" date;--> statement-breakpoint
ALTER TABLE "employee" ADD COLUMN "deactivated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "employee" ADD COLUMN "deactivated_by" uuid;--> statement-breakpoint
ALTER TABLE "employee" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "employee_invitation" ADD CONSTRAINT "employee_invitation_employee_user_id_employee_user_id_fk" FOREIGN KEY ("employee_user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_invitation" ADD CONSTRAINT "employee_invitation_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_invitation" ADD CONSTRAINT "employee_invitation_revoked_by_user_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_invitation_open_uq" ON "employee_invitation" USING btree ("employee_user_id") WHERE "employee_invitation"."consumed_at" is null and "employee_invitation"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "employee_invitation_employee_idx" ON "employee_invitation" USING btree ("employee_user_id","created_at");--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_deactivated_by_user_id_fk" FOREIGN KEY ("deactivated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "employee_status_idx" ON "employee" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_code_lower_uq" ON "employee" USING btree (lower("employee_code")) WHERE "employee"."employee_code" is not null;--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_job_title_not_blank_ck" CHECK ("employee"."job_title" is null or length(trim("employee"."job_title")) > 0);--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_department_not_blank_ck" CHECK ("employee"."department" is null or length(trim("employee"."department")) > 0);--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_code_format_ck" CHECK ("employee"."employee_code" is null or "employee"."employee_code" ~ '^[A-Za-z0-9][A-Za-z0-9._/-]*$');--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_phone_format_ck" CHECK ("employee"."phone" is null or "employee"."phone" ~ '^\+?[0-9][0-9 ().-]{4,38}$');--> statement-breakpoint
-- Existing inactive employees get a deactivation time before the check below.
UPDATE "employee" SET "deactivated_at" = "updated_at"
  WHERE "status" = 'inactive' AND "deactivated_at" IS NULL;--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_deactivated_ck" CHECK (("employee"."status" = 'inactive') = ("employee"."deactivated_at" is not null));--> statement-breakpoint
ALTER TABLE "employee" ADD CONSTRAINT "employee_version_ck" CHECK ("employee"."version" >= 1);--> statement-breakpoint
-- Invitation rows can be closed (consumed or revoked) and have delivery
-- bookkeeping updated, nothing else: a token cannot be re-keyed, re-targeted,
-- extended or reopened. Same scope as the other guards: superusers and the
-- table owner can bypass triggers (docs/DATABASE.md).
CREATE FUNCTION "chronexa_employee_invitation_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Invitations cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id
     OR NEW.employee_user_id <> OLD.employee_user_id
     OR NEW.email <> OLD.email
     OR NEW.token_hash <> OLD.token_hash
     OR NEW.expires_at <> OLD.expires_at
     OR NEW.created_at <> OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'Invitation details cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (OLD.consumed_at IS NOT NULL
        AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)
     OR (OLD.revoked_at IS NOT NULL
        AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
             OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by)) THEN
    RAISE EXCEPTION 'A closed invitation cannot be reopened'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "employee_invitation_guard"
  BEFORE UPDATE OR DELETE ON "employee_invitation"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_employee_invitation_guard"();
--> statement-breakpoint
CREATE TRIGGER "employee_invitation_no_truncate"
  BEFORE TRUNCATE ON "employee_invitation"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_block_truncate"();
