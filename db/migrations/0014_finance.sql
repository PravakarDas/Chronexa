CREATE TYPE "public"."finance_fee_basis" AS ENUM('gross', 'after_marketplace_fee');--> statement-breakpoint
CREATE TYPE "public"."finance_fee_kind" AS ENUM('marketplace', 'processing');--> statement-breakpoint
CREATE TYPE "public"."finance_transaction_kind" AS ENUM('payment', 'refund', 'exemption');--> statement-breakpoint
CREATE TYPE "public"."project_rate_kind" AS ENUM('hourly_rate', 'monthly_amount');--> statement-breakpoint
CREATE TABLE "employee_cost_rate" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"monthly_salary" numeric(19, 4) NOT NULL,
	"salary_currency" char(3) NOT NULL,
	"monthly_minutes" integer NOT NULL,
	"usd_rate" numeric(18, 12) NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" varchar(500),
	"replaced_by_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_cost_rate_values_ck" CHECK ("employee_cost_rate"."monthly_salary" >= 0 and "employee_cost_rate"."monthly_minutes" between 1 and 44640
        and "employee_cost_rate"."usd_rate" > 0 and "employee_cost_rate"."salary_currency" ~ '^[A-Z]{3}$'
        and ("employee_cost_rate"."salary_currency" <> 'USD' or "employee_cost_rate"."usd_rate" = 1)),
	CONSTRAINT "employee_cost_rate_void_ck" CHECK (("employee_cost_rate"."voided_at" is null) = ("employee_cost_rate"."void_reason" is null) and ("employee_cost_rate"."void_reason" is null or length(trim("employee_cost_rate"."void_reason")) > 0)),
	CONSTRAINT "employee_cost_rate_replaced_ck" CHECK ("employee_cost_rate"."replaced_by_id" is null or ("employee_cost_rate"."voided_at" is not null and "employee_cost_rate"."replaced_by_id" <> "employee_cost_rate"."id")),
	CONSTRAINT "employee_cost_rate_version_ck" CHECK ("employee_cost_rate"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "finance_cost_recalculation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"reason" varchar(500) NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finance_cost_recalculation_ck" CHECK ("finance_cost_recalculation"."to_date" >= "finance_cost_recalculation"."from_date" and length(trim("finance_cost_recalculation"."reason")) > 0)
);
--> statement-breakpoint
CREATE TABLE "finance_currency" (
	"code" char(3) PRIMARY KEY NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finance_currency_code_format_ck" CHECK ("finance_currency"."code" ~ '^[A-Z]{3}$'),
	CONSTRAINT "finance_currency_usd_active_ck" CHECK ("finance_currency"."code" <> 'USD' or "finance_currency"."is_active"),
	CONSTRAINT "finance_currency_version_ck" CHECK ("finance_currency"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "finance_fee_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "finance_fee_kind" NOT NULL,
	"marketplace_id" uuid,
	"marketplace_category" varchar(40) DEFAULT 'marketplace' NOT NULL,
	"payment_method_id" uuid,
	"payment_method_category" varchar(40) DEFAULT 'payment_method' NOT NULL,
	"project_id" uuid,
	"task_id" uuid,
	"basis" "finance_fee_basis" DEFAULT 'gross' NOT NULL,
	"percent" numeric(7, 4),
	"fixed_amount" numeric(19, 4),
	"fixed_currency" char(3),
	"effective_from" date NOT NULL,
	"deactivated_at" timestamp with time zone,
	"deactivated_by" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finance_fee_rule_categories_ck" CHECK ("finance_fee_rule"."marketplace_category" = 'marketplace' and "finance_fee_rule"."payment_method_category" = 'payment_method'),
	CONSTRAINT "finance_fee_rule_kind_ck" CHECK (("finance_fee_rule"."kind" = 'marketplace' and "finance_fee_rule"."payment_method_id" is null and "finance_fee_rule"."basis" = 'gross')
       or ("finance_fee_rule"."kind" = 'processing' and "finance_fee_rule"."marketplace_id" is null)),
	CONSTRAINT "finance_fee_rule_task_ck" CHECK ("finance_fee_rule"."task_id" is null or "finance_fee_rule"."project_id" is not null),
	CONSTRAINT "finance_fee_rule_values_ck" CHECK (("finance_fee_rule"."percent" is not null or "finance_fee_rule"."fixed_amount" is not null)
        and ("finance_fee_rule"."percent" is null or "finance_fee_rule"."percent" between 0 and 100)
        and ("finance_fee_rule"."fixed_amount" is null or "finance_fee_rule"."fixed_amount" >= 0)
        and (("finance_fee_rule"."fixed_amount" is null) = ("finance_fee_rule"."fixed_currency" is null))
        and ("finance_fee_rule"."fixed_currency" is null or "finance_fee_rule"."fixed_currency" ~ '^[A-Z]{3}$')),
	CONSTRAINT "finance_fee_rule_version_ck" CHECK ("finance_fee_rule"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "finance_transaction" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid,
	"kind" "finance_transaction_kind" NOT NULL,
	"occurred_on" date NOT NULL,
	"currency_code" char(3) NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"usd_rate" numeric(18, 12),
	"amount_usd" numeric GENERATED ALWAYS AS (round(amount * usd_rate, 2)) STORED,
	"contract_currency" char(3) NOT NULL,
	"settled_amount" numeric(19, 4) NOT NULL,
	"marketplace_id" uuid,
	"marketplace_category" varchar(40) DEFAULT 'marketplace' NOT NULL,
	"payment_method_id" uuid,
	"payment_method_category" varchar(40) DEFAULT 'payment_method' NOT NULL,
	"marketplace_fee" numeric(19, 4) DEFAULT '0' NOT NULL,
	"marketplace_fee_calculated" numeric(19, 4),
	"marketplace_fee_rule_id" uuid,
	"marketplace_fee_usd" numeric GENERATED ALWAYS AS (round(marketplace_fee * usd_rate, 2)) STORED,
	"processing_fee" numeric(19, 4) DEFAULT '0' NOT NULL,
	"processing_fee_calculated" numeric(19, 4),
	"processing_fee_rule_id" uuid,
	"processing_fee_usd" numeric GENERATED ALWAYS AS (round(processing_fee * usd_rate, 2)) STORED,
	"refund_of_id" uuid,
	"transaction_reference" varchar(200),
	"notes" varchar(2000),
	"reason" varchar(500),
	"client_request_id" uuid NOT NULL,
	"request_hash" varchar(64) NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" varchar(500),
	"replaced_by_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finance_transaction_categories_ck" CHECK ("finance_transaction"."marketplace_category" = 'marketplace' and "finance_transaction"."payment_method_category" = 'payment_method'),
	CONSTRAINT "finance_transaction_currency_ck" CHECK ("finance_transaction"."currency_code" ~ '^[A-Z]{3}$' and "finance_transaction"."contract_currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "finance_transaction_amounts_ck" CHECK ("finance_transaction"."amount" > 0 and "finance_transaction"."settled_amount" > 0
        and "finance_transaction"."marketplace_fee" >= 0 and "finance_transaction"."processing_fee" >= 0
        and ("finance_transaction"."marketplace_fee_calculated" is null or "finance_transaction"."marketplace_fee_calculated" >= 0)
        and ("finance_transaction"."processing_fee_calculated" is null or "finance_transaction"."processing_fee_calculated" >= 0)
        and "finance_transaction"."marketplace_fee" + "finance_transaction"."processing_fee" <= "finance_transaction"."amount"),
	CONSTRAINT "finance_transaction_settled_ck" CHECK ("finance_transaction"."currency_code" <> "finance_transaction"."contract_currency" or "finance_transaction"."settled_amount" = "finance_transaction"."amount"),
	CONSTRAINT "finance_transaction_rate_ck" CHECK (("finance_transaction"."usd_rate" is null or ("finance_transaction"."usd_rate" > 0 and "finance_transaction"."amount" * "finance_transaction"."usd_rate" < 1000000000000000))
        and ("finance_transaction"."currency_code" <> 'USD' or "finance_transaction"."usd_rate" is null or "finance_transaction"."usd_rate" = 1)),
	CONSTRAINT "finance_transaction_kind_ck" CHECK (case "finance_transaction"."kind"
        when 'payment' then "finance_transaction"."usd_rate" is not null and "finance_transaction"."refund_of_id" is null and "finance_transaction"."reason" is null
        when 'refund' then "finance_transaction"."usd_rate" is not null and "finance_transaction"."refund_of_id" is not null and "finance_transaction"."reason" is null
          and "finance_transaction"."marketplace_fee_calculated" is null and "finance_transaction"."processing_fee_calculated" is null
          and "finance_transaction"."marketplace_fee_rule_id" is null and "finance_transaction"."processing_fee_rule_id" is null
        else "finance_transaction"."usd_rate" is null and "finance_transaction"."refund_of_id" is null
          and "finance_transaction"."reason" is not null and length(trim("finance_transaction"."reason")) > 0
          and "finance_transaction"."currency_code" = "finance_transaction"."contract_currency"
          and "finance_transaction"."marketplace_id" is null and "finance_transaction"."payment_method_id" is null
          and "finance_transaction"."marketplace_fee" = 0 and "finance_transaction"."processing_fee" = 0
          and "finance_transaction"."marketplace_fee_calculated" is null and "finance_transaction"."processing_fee_calculated" is null
          and "finance_transaction"."marketplace_fee_rule_id" is null and "finance_transaction"."processing_fee_rule_id" is null
          and "finance_transaction"."transaction_reference" is null
      end),
	CONSTRAINT "finance_transaction_text_ck" CHECK (("finance_transaction"."transaction_reference" is null or length(trim("finance_transaction"."transaction_reference")) > 0)
        and ("finance_transaction"."notes" is null or length(trim("finance_transaction"."notes")) > 0)),
	CONSTRAINT "finance_transaction_request_hash_ck" CHECK ("finance_transaction"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "finance_transaction_void_ck" CHECK (("finance_transaction"."voided_at" is null) = ("finance_transaction"."void_reason" is null) and ("finance_transaction"."void_reason" is null or length(trim("finance_transaction"."void_reason")) > 0)),
	CONSTRAINT "finance_transaction_replaced_ck" CHECK ("finance_transaction"."replaced_by_id" is null or ("finance_transaction"."voided_at" is not null and "finance_transaction"."replaced_by_id" <> "finance_transaction"."id")),
	CONSTRAINT "finance_transaction_version_ck" CHECK ("finance_transaction"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_finance" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"billing_start_month" date,
	"billing_end_month" date,
	"billing_confirmed_at" timestamp with time zone,
	"contract_usd_rate" numeric(18, 12),
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_finance_months_ck" CHECK (("project_finance"."billing_start_month" is null or extract(day from "project_finance"."billing_start_month") = 1)
        and ("project_finance"."billing_end_month" is null or extract(day from "project_finance"."billing_end_month") = 1)
        and ("project_finance"."billing_end_month" is null or ("project_finance"."billing_start_month" is not null and "project_finance"."billing_end_month" >= "project_finance"."billing_start_month"))),
	CONSTRAINT "project_finance_rate_ck" CHECK ("project_finance"."contract_usd_rate" is null or "project_finance"."contract_usd_rate" > 0),
	CONSTRAINT "project_finance_version_ck" CHECK ("project_finance"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_rate_period" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"rate_kind" "project_rate_kind" NOT NULL,
	"effective_from" date NOT NULL,
	"amount" numeric(19, 4) NOT NULL,
	"currency_code" char(3) NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by" uuid,
	"void_reason" varchar(500),
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_rate_period_amount_ck" CHECK ("project_rate_period"."amount" > 0),
	CONSTRAINT "project_rate_period_month_ck" CHECK ("project_rate_period"."rate_kind" <> 'monthly_amount' or extract(day from "project_rate_period"."effective_from") = 1),
	CONSTRAINT "project_rate_period_currency_ck" CHECK ("project_rate_period"."currency_code" ~ '^[A-Z]{3}$'),
	CONSTRAINT "project_rate_period_void_ck" CHECK (("project_rate_period"."voided_at" is null) = ("project_rate_period"."void_reason" is null) and ("project_rate_period"."void_reason" is null or length(trim("project_rate_period"."void_reason")) > 0)),
	CONSTRAINT "project_rate_period_version_ck" CHECK ("project_rate_period"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "task_price" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"amount" numeric(19, 4),
	"currency_code" char(3) NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_price_amount_ck" CHECK ("task_price"."amount" is null or "task_price"."amount" >= 0),
	CONSTRAINT "task_price_currency_ck" CHECK ("task_price"."currency_code" ~ '^[A-Z]{3}$'),
	CONSTRAINT "task_price_version_ck" CHECK ("task_price"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "time_entry_cost" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"time_entry_id" uuid NOT NULL,
	"entry_version" integer NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid,
	"work_date" date NOT NULL,
	"duration_minutes" integer NOT NULL,
	"cost_rate_id" uuid,
	"cost_usd" numeric(28, 10),
	"recalculation_id" uuid,
	"superseded_at" timestamp with time zone,
	"superseded_by_recalculation_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "time_entry_cost_values_ck" CHECK ("time_entry_cost"."entry_version" >= 1 and "time_entry_cost"."duration_minutes" between 1 and 1440
        and (("time_entry_cost"."cost_rate_id" is null) = ("time_entry_cost"."cost_usd" is null))
        and ("time_entry_cost"."cost_usd" is null or "time_entry_cost"."cost_usd" >= 0)
        and (("time_entry_cost"."superseded_at" is null) = ("time_entry_cost"."superseded_by_recalculation_id" is null)))
);
--> statement-breakpoint
ALTER TABLE "employee_cost_rate" ADD CONSTRAINT "employee_cost_rate_user_id_employee_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_cost_rate" ADD CONSTRAINT "employee_cost_rate_voided_by_user_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_cost_rate" ADD CONSTRAINT "employee_cost_rate_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_cost_rate" ADD CONSTRAINT "employee_cost_rate_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_cost_rate" ADD CONSTRAINT "employee_cost_rate_replaced_by_fk" FOREIGN KEY ("replaced_by_id") REFERENCES "public"."employee_cost_rate"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_cost_recalculation" ADD CONSTRAINT "finance_cost_recalculation_user_id_employee_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."employee"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_cost_recalculation" ADD CONSTRAINT "finance_cost_recalculation_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_currency" ADD CONSTRAINT "finance_currency_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_currency" ADD CONSTRAINT "finance_currency_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_fee_rule" ADD CONSTRAINT "finance_fee_rule_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_fee_rule" ADD CONSTRAINT "finance_fee_rule_deactivated_by_user_id_fk" FOREIGN KEY ("deactivated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_fee_rule" ADD CONSTRAINT "finance_fee_rule_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_fee_rule" ADD CONSTRAINT "finance_fee_rule_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_fee_rule" ADD CONSTRAINT "finance_fee_rule_marketplace_fk" FOREIGN KEY ("marketplace_id","marketplace_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_fee_rule" ADD CONSTRAINT "finance_fee_rule_payment_method_fk" FOREIGN KEY ("payment_method_id","payment_method_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_fee_rule" ADD CONSTRAINT "finance_fee_rule_task_fk" FOREIGN KEY ("project_id","task_id") REFERENCES "public"."task"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_marketplace_fee_rule_id_finance_fee_rule_id_fk" FOREIGN KEY ("marketplace_fee_rule_id") REFERENCES "public"."finance_fee_rule"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_processing_fee_rule_id_finance_fee_rule_id_fk" FOREIGN KEY ("processing_fee_rule_id") REFERENCES "public"."finance_fee_rule"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_voided_by_user_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_task_fk" FOREIGN KEY ("project_id","task_id") REFERENCES "public"."task"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_marketplace_fk" FOREIGN KEY ("marketplace_id","marketplace_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_payment_method_fk" FOREIGN KEY ("payment_method_id","payment_method_category") REFERENCES "public"."reference_item"("id","category") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_refund_of_fk" FOREIGN KEY ("refund_of_id") REFERENCES "public"."finance_transaction"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_transaction" ADD CONSTRAINT "finance_transaction_replaced_by_fk" FOREIGN KEY ("replaced_by_id") REFERENCES "public"."finance_transaction"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_finance" ADD CONSTRAINT "project_finance_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_finance" ADD CONSTRAINT "project_finance_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_finance" ADD CONSTRAINT "project_finance_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_rate_period" ADD CONSTRAINT "project_rate_period_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_rate_period" ADD CONSTRAINT "project_rate_period_voided_by_user_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_rate_period" ADD CONSTRAINT "project_rate_period_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_rate_period" ADD CONSTRAINT "project_rate_period_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_price" ADD CONSTRAINT "task_price_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_price" ADD CONSTRAINT "task_price_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_price" ADD CONSTRAINT "task_price_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_price" ADD CONSTRAINT "task_price_task_fk" FOREIGN KEY ("project_id","task_id") REFERENCES "public"."task"("project_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entry_cost" ADD CONSTRAINT "time_entry_cost_time_entry_id_time_entry_id_fk" FOREIGN KEY ("time_entry_id") REFERENCES "public"."time_entry"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entry_cost" ADD CONSTRAINT "time_entry_cost_cost_rate_id_employee_cost_rate_id_fk" FOREIGN KEY ("cost_rate_id") REFERENCES "public"."employee_cost_rate"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entry_cost" ADD CONSTRAINT "time_entry_cost_recalculation_id_finance_cost_recalculation_id_fk" FOREIGN KEY ("recalculation_id") REFERENCES "public"."finance_cost_recalculation"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entry_cost" ADD CONSTRAINT "time_entry_cost_superseded_by_recalculation_id_finance_cost_recalculation_id_fk" FOREIGN KEY ("superseded_by_recalculation_id") REFERENCES "public"."finance_cost_recalculation"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_entry_cost" ADD CONSTRAINT "time_entry_cost_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_cost_rate_active_uq" ON "employee_cost_rate" USING btree ("user_id","effective_from") WHERE "employee_cost_rate"."voided_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_cost_rate_replaced_by_uq" ON "employee_cost_rate" USING btree ("replaced_by_id") WHERE "employee_cost_rate"."replaced_by_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "finance_fee_rule_active_uq" ON "finance_fee_rule" USING btree ("kind",coalesce("marketplace_id", '00000000-0000-0000-0000-000000000000'::uuid),coalesce("payment_method_id", '00000000-0000-0000-0000-000000000000'::uuid),coalesce("project_id", '00000000-0000-0000-0000-000000000000'::uuid),coalesce("task_id", '00000000-0000-0000-0000-000000000000'::uuid),"effective_from") WHERE "finance_fee_rule"."deactivated_at" is null;--> statement-breakpoint
CREATE INDEX "finance_fee_rule_project_idx" ON "finance_fee_rule" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "finance_transaction_request_uq" ON "finance_transaction" USING btree ("created_by","client_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "finance_transaction_replaced_by_uq" ON "finance_transaction" USING btree ("replaced_by_id") WHERE "finance_transaction"."replaced_by_id" is not null;--> statement-breakpoint
CREATE INDEX "finance_transaction_project_date_idx" ON "finance_transaction" USING btree ("project_id","occurred_on");--> statement-breakpoint
CREATE INDEX "finance_transaction_date_idx" ON "finance_transaction" USING btree ("occurred_on");--> statement-breakpoint
CREATE INDEX "finance_transaction_refund_of_idx" ON "finance_transaction" USING btree ("refund_of_id") WHERE "finance_transaction"."refund_of_id" is not null;--> statement-breakpoint
CREATE INDEX "finance_transaction_reference_idx" ON "finance_transaction" USING btree ("payment_method_id",lower("transaction_reference")) WHERE "finance_transaction"."voided_at" is null and "finance_transaction"."transaction_reference" is not null;--> statement-breakpoint
CREATE INDEX "finance_transaction_marketplace_idx" ON "finance_transaction" USING btree ("marketplace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_rate_period_active_uq" ON "project_rate_period" USING btree ("project_id","rate_kind","effective_from") WHERE "project_rate_period"."voided_at" is null;--> statement-breakpoint
CREATE INDEX "project_rate_period_project_idx" ON "project_rate_period" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "task_price_project_idx" ON "task_price" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "time_entry_cost_current_uq" ON "time_entry_cost" USING btree ("time_entry_id","entry_version") WHERE "time_entry_cost"."superseded_at" is null;--> statement-breakpoint
CREATE INDEX "time_entry_cost_project_idx" ON "time_entry_cost" USING btree ("project_id","work_date");--> statement-breakpoint
CREATE INDEX "time_entry_cost_user_idx" ON "time_entry_cost" USING btree ("user_id","work_date");
--> statement-breakpoint

-- ---------------------------------------------------------------- guards
-- Finance (FN2). Custom SQL, hand-written; everything above this line was
-- generated by drizzle-kit from server/modules/finance/schema.ts.
--
-- Messages are matched exactly by server/modules/finance/constants.ts
-- (FINANCE_DB_MESSAGES) and contain no record values.
--
-- Lock order inside the guards (the services take these locks first, so the
-- guards only re-acquire them): client FOR SHARE → project FOR SHARE →
-- project_pricing FOR SHARE (contract currency) or the original payment FOR
-- UPDATE (refunds). Uses chronexa_company_timezone()
-- and chronexa_time_written_here() from migration 0013 (unchanged).

-- ---------------------------------------------------------------- seed

INSERT INTO "finance_currency" ("code") VALUES ('USD');
--> statement-breakpoint

-- ---------------------------------------------------------------- shared

CREATE FUNCTION "chronexa_finance_no_truncate"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Financial records cannot be truncated'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint

CREATE FUNCTION "chronexa_finance_require_read_committed"() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- Refund limits and the void checks read fresh rows after taking their
  -- locks; that needs a new snapshot per statement.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Financial records can only be changed in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
END;
$$;
--> statement-breakpoint

-- Refuses writes of an archived client or project. Locks client, then
-- project, FOR SHARE, so archiving waits for (or is waited on by) the write.
CREATE FUNCTION "chronexa_finance_project_writable"(pid uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  cid uuid;
  c_archived timestamptz;
  p_archived timestamptz;
BEGIN
  SELECT p.client_id INTO cid FROM "project" p WHERE p.id = pid;
  SELECT c.archived_at INTO c_archived FROM "client" c WHERE c.id = cid FOR SHARE;
  IF c_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Financial records of an archived client are read-only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT p.archived_at INTO p_archived FROM "project" p WHERE p.id = pid FOR SHARE;
  IF p_archived IS NOT NULL THEN
    RAISE EXCEPTION 'Financial records of an archived project are read-only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;
--> statement-breakpoint

-- Shared by every finance table that is versioned: never deleted, version
-- 1 on insert and +1 on every update.
CREATE FUNCTION "chronexa_finance_check_version"(op text, old_v integer, new_v integer) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF (op = 'INSERT' AND new_v <> 1) OR (op = 'UPDATE' AND new_v <> old_v + 1) THEN
    RAISE EXCEPTION 'A financial record''s version must increase by exactly one'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;
--> statement-breakpoint

-- A payment, exemption or rate period uses the project's contract currency
-- (project_pricing). The pricing row is locked FOR SHARE, so a concurrent
-- currency change waits for (or is waited on by) the write.
CREATE FUNCTION "chronexa_finance_require_contract_currency"(pid uuid, currency text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  contract text;
BEGIN
  SELECT p.currency_code INTO contract FROM "project_pricing" p WHERE p.project_id = pid FOR SHARE;
  IF contract IS DISTINCT FROM currency THEN
    RAISE EXCEPTION 'A financial record must use the contract currency of its project'
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------- finance_currency

CREATE FUNCTION "chronexa_finance_currency_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Financial records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.code <> OLD.code OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'The project and creation details of a financial record never change'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  PERFORM "chronexa_finance_check_version"(TG_OP, (to_jsonb(OLD) ->> 'version')::integer, NEW.version);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "finance_currency_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "finance_currency"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_finance_currency_guard"();
--> statement-breakpoint

-- ---------------------------------------------------------------- versioned project rows

-- project_finance and task_price: never deleted; project (and task) and
-- creation details never change; version 1 then +1; archived client or
-- project read-only.
CREATE FUNCTION "chronexa_finance_project_row_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Financial records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.project_id <> OLD.project_id OR NEW.created_at <> OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR (to_jsonb(NEW) ->> 'task_id') IS DISTINCT FROM (to_jsonb(OLD) ->> 'task_id') THEN
      RAISE EXCEPTION 'The project and creation details of a financial record never change'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  PERFORM "chronexa_finance_check_version"(TG_OP, (to_jsonb(OLD) ->> 'version')::integer, NEW.version);
  PERFORM "chronexa_finance_project_writable"(NEW.project_id);
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_finance_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "project_finance"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_finance_project_row_guard"();
--> statement-breakpoint
CREATE TRIGGER "task_price_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "task_price"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_finance_project_row_guard"();
--> statement-breakpoint

-- ---------------------------------------------------------------- immutable rows

-- project_rate_period, finance_fee_rule and employee_cost_rate: inserted at
-- version 1 and never changed again except one final void / deactivation
-- (only those columns, version and updated_*). Archived client or project:
-- read-only (rows tied to a project).
CREATE FUNCTION "chronexa_finance_immutable_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  close_cols text[];
  closed_old boolean;
  closed_new boolean;
  pid uuid;
  r record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Financial records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_TABLE_NAME = 'finance_fee_rule' THEN
    close_cols := ARRAY['deactivated_at', 'deactivated_by', 'version', 'updated_by', 'updated_at'];
    closed_new := (to_jsonb(NEW) ->> 'deactivated_at') IS NOT NULL;
    closed_old := TG_OP = 'UPDATE' AND (to_jsonb(OLD) ->> 'deactivated_at') IS NOT NULL;
  ELSE
    close_cols := ARRAY['voided_at', 'voided_by', 'void_reason', 'replaced_by_id', 'version', 'updated_by', 'updated_at'];
    closed_new := (to_jsonb(NEW) ->> 'voided_at') IS NOT NULL;
    closed_old := TG_OP = 'UPDATE' AND (to_jsonb(OLD) ->> 'voided_at') IS NOT NULL;
  END IF;
  PERFORM "chronexa_finance_check_version"(TG_OP, (to_jsonb(OLD) ->> 'version')::integer, NEW.version);
  IF TG_OP = 'INSERT' THEN
    IF closed_new OR (to_jsonb(NEW) ->> 'replaced_by_id') IS NOT NULL THEN
      RAISE EXCEPTION 'A recorded financial entry cannot be changed, only voided'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSE
    IF closed_old THEN
      RAISE EXCEPTION 'A voided financial entry cannot be changed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT closed_new
       OR (to_jsonb(NEW) - close_cols) IS DISTINCT FROM (to_jsonb(OLD) - close_cols) THEN
      RAISE EXCEPTION 'A recorded financial entry cannot be changed, only voided'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Salary corrections: the replacement is a new period of the same
    -- employee, inserted by this transaction (xmin, version 1), not voided.
    -- (Fields are read through to_jsonb: this function serves three tables.)
    IF TG_TABLE_NAME = 'employee_cost_rate' THEN
      IF (to_jsonb(NEW) ->> 'replaced_by_id') IS NOT NULL THEN
        SELECT c.user_id, c.version, c.voided_at, c.xmin AS row_xmin INTO r
          FROM "employee_cost_rate" c WHERE c.id = (to_jsonb(NEW) ->> 'replaced_by_id')::uuid;
        IF r.user_id IS DISTINCT FROM (to_jsonb(NEW) ->> 'user_id')::uuid
           OR r.voided_at IS NOT NULL OR r.version IS DISTINCT FROM 1
           OR NOT coalesce("chronexa_time_written_here"(r.row_xmin), false) THEN
          RAISE EXCEPTION 'A salary correction must be replaced by a new period of the same employee'
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;
    END IF;
  END IF;
  pid := (to_jsonb(NEW) ->> 'project_id')::uuid;
  IF pid IS NOT NULL THEN
    PERFORM "chronexa_finance_project_writable"(pid);
  END IF;
  IF TG_OP = 'INSERT' AND TG_TABLE_NAME = 'project_rate_period' THEN
    PERFORM "chronexa_finance_require_contract_currency"(pid, to_jsonb(NEW) ->> 'currency_code');
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_rate_period_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "project_rate_period"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_finance_immutable_guard"();
--> statement-breakpoint
CREATE TRIGGER "finance_fee_rule_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "finance_fee_rule"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_finance_immutable_guard"();
--> statement-breakpoint
CREATE TRIGGER "employee_cost_rate_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "employee_cost_rate"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_finance_immutable_guard"();
--> statement-breakpoint

-- ---------------------------------------------------------------- finance_transaction

-- * never deleted; READ COMMITTED only; inserted at version 1, not voided,
--   dated on or before today (company timezone);
-- * the only update is one final void: nothing but the void columns,
--   replaced_by_id, version (+1) and updated_* change;
-- * a payment with an active refund cannot be voided;
-- * a replacement (set when voiding) is a record of the same kind and
--   project (a refund: of the same payment) inserted by this transaction
--   (xmin, version 1), not voided; one replacement per original (unique
--   index), so chains have no cycles (an older row can never be "inserted
--   here");
-- * a payment or exemption uses the project's contract currency;
-- * a refund locks its payment FOR UPDATE and must refer to an active
--   payment of the same project, currency, contract currency and task,
--   dated no earlier than the payment; its totals are checked at commit
--   (deferred, below);
-- * archived client or project: read-only.
CREATE FUNCTION "chronexa_finance_transaction_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tz text := "chronexa_company_timezone"();
  void_cols text[] := ARRAY['voided_at', 'voided_by', 'void_reason', 'replaced_by_id',
    'version', 'updated_by', 'updated_at',
    -- Generated columns: still NULL in NEW inside a BEFORE trigger. They
    -- cannot be written and follow columns that are compared.
    'amount_usd', 'marketplace_fee_usd', 'processing_fee_usd'];
  o record;
  r record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Financial records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM "chronexa_finance_require_read_committed"();
  PERFORM "chronexa_finance_check_version"(TG_OP, (to_jsonb(OLD) ->> 'version')::integer, NEW.version);

  IF TG_OP = 'INSERT' THEN
    IF NEW.voided_at IS NOT NULL OR NEW.replaced_by_id IS NOT NULL THEN
      RAISE EXCEPTION 'A recorded financial entry cannot be changed, only voided'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.occurred_on > (now() AT TIME ZONE tz)::date THEN
      RAISE EXCEPTION 'A financial transaction cannot be dated in the future'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM "chronexa_finance_project_writable"(NEW.project_id);
    IF NEW.kind = 'refund' THEN
      SELECT t.project_id, t.kind, t.voided_at, t.currency_code, t.contract_currency,
             t.task_id, t.occurred_on
        INTO o FROM "finance_transaction" t WHERE t.id = NEW.refund_of_id FOR UPDATE;
      IF o.kind IS DISTINCT FROM 'payment' OR o.voided_at IS NOT NULL
         OR o.project_id IS DISTINCT FROM NEW.project_id
         OR o.currency_code IS DISTINCT FROM NEW.currency_code
         OR o.contract_currency IS DISTINCT FROM NEW.contract_currency
         OR o.task_id IS DISTINCT FROM NEW.task_id THEN
        RAISE EXCEPTION 'A refund must belong to an active payment of the same project, currency and task'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.occurred_on < o.occurred_on THEN
        RAISE EXCEPTION 'A refund cannot be dated before its payment'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      PERFORM "chronexa_finance_require_contract_currency"(NEW.project_id, NEW.contract_currency);
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: voiding only.
  IF OLD.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'A voided financial entry cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.voided_at IS NULL
     OR (to_jsonb(NEW) - void_cols) IS DISTINCT FROM (to_jsonb(OLD) - void_cols) THEN
    RAISE EXCEPTION 'A recorded financial entry cannot be changed, only voided'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM "chronexa_finance_project_writable"(NEW.project_id);
  IF OLD.kind = 'payment' AND EXISTS (
    SELECT 1 FROM "finance_transaction" t
     WHERE t.refund_of_id = OLD.id AND t.voided_at IS NULL
  ) THEN
    RAISE EXCEPTION 'A payment with active refunds cannot be voided'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.replaced_by_id IS NOT NULL THEN
    SELECT t.kind, t.project_id, t.refund_of_id, t.voided_at, t.version, t.xmin AS row_xmin
      INTO r FROM "finance_transaction" t WHERE t.id = NEW.replaced_by_id;
    IF r.kind IS DISTINCT FROM OLD.kind OR r.project_id IS DISTINCT FROM OLD.project_id
       OR r.refund_of_id IS DISTINCT FROM OLD.refund_of_id
       OR r.voided_at IS NOT NULL OR r.version IS DISTINCT FROM 1
       OR NOT coalesce("chronexa_time_written_here"(r.row_xmin), false) THEN
      RAISE EXCEPTION 'A correction must be replaced by a new record of the same kind and project'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "finance_transaction_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "finance_transaction"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_finance_transaction_guard"();
--> statement-breakpoint

-- At commit (deferred, so a refund correction may insert the replacement
-- before voiding the original): the active refunds of a payment never
-- exceed its amount, its settled amount, or its marketplace and processing
-- fees. The payment row is locked FOR UPDATE (already held by the refund's
-- insert), then the totals are read with a fresh snapshot, so concurrent
-- refunds of one payment are checked one after the other.
CREATE FUNCTION "chronexa_finance_refund_limits_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o record;
  s record;
BEGIN
  SELECT t.amount, t.settled_amount, t.marketplace_fee, t.processing_fee INTO o
    FROM "finance_transaction" t WHERE t.id = NEW.refund_of_id FOR UPDATE;
  SELECT coalesce(sum(t.amount), 0) AS amount,
         coalesce(sum(t.settled_amount), 0) AS settled,
         coalesce(sum(t.marketplace_fee), 0) AS mfee,
         coalesce(sum(t.processing_fee), 0) AS pfee
    INTO s FROM "finance_transaction" t
   WHERE t.refund_of_id = NEW.refund_of_id AND t.voided_at IS NULL;
  IF s.amount > o.amount OR s.settled > o.settled_amount
     OR s.mfee > o.marketplace_fee OR s.pfee > o.processing_fee THEN
    RAISE EXCEPTION 'Refunds cannot exceed the payment amount, settled amount or fees'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "finance_transaction_refund_limits"
  AFTER INSERT OR UPDATE ON "finance_transaction"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind = 'refund')
  EXECUTE FUNCTION "chronexa_finance_refund_limits_check"();
--> statement-breakpoint

-- ---------------------------------------------------------------- project_pricing (Projects, migration 0007)

-- Once a project has financial records (any ledger record, rate period or
-- task price amount), its pricing changes only through Finance: in a
-- transaction that also wrote the project's project_finance row (xmin).
-- The contract currency never changes while active records use another
-- currency (absolute, also through Finance). Projects without financial
-- records are unaffected, including with Finance disabled. READ COMMITTED
-- only: an older snapshot could miss a record committed meanwhile.
CREATE FUNCTION "chronexa_project_pricing_finance_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "chronexa_finance_require_read_committed"();
  IF EXISTS (SELECT 1 FROM "finance_transaction" t WHERE t.project_id = NEW.project_id)
     OR EXISTS (SELECT 1 FROM "project_rate_period" r WHERE r.project_id = NEW.project_id)
     OR EXISTS (SELECT 1 FROM "task_price" p WHERE p.project_id = NEW.project_id AND p.amount IS NOT NULL) THEN
    IF NOT EXISTS (
      SELECT 1 FROM "project_finance" f
       WHERE f.project_id = NEW.project_id
         AND coalesce("chronexa_time_written_here"(f.xmin), false)
    ) THEN
      RAISE EXCEPTION 'Pricing of a project with financial records changes only through Finance'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF EXISTS (SELECT 1 FROM "finance_transaction" t
                WHERE t.project_id = NEW.project_id AND t.voided_at IS NULL
                  AND t.contract_currency <> NEW.currency_code)
       OR EXISTS (SELECT 1 FROM "project_rate_period" r
                   WHERE r.project_id = NEW.project_id AND r.voided_at IS NULL
                     AND r.currency_code <> NEW.currency_code)
       OR EXISTS (SELECT 1 FROM "task_price" p
                   WHERE p.project_id = NEW.project_id AND p.amount IS NOT NULL
                     AND p.currency_code <> NEW.currency_code) THEN
      RAISE EXCEPTION 'The contract currency cannot change while financial records use another currency'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "project_pricing_finance_guard"
  BEFORE INSERT OR UPDATE ON "project_pricing"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_project_pricing_finance_guard"();
--> statement-breakpoint

-- ---------------------------------------------------------------- costs (services: Batch 2)

CREATE FUNCTION "chronexa_finance_cost_recalculation_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Financial records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RAISE EXCEPTION 'A cost recalculation cannot be changed'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "finance_cost_recalculation_guard"
  BEFORE UPDATE OR DELETE ON "finance_cost_recalculation"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_finance_cost_recalculation_guard"();
--> statement-breakpoint

-- * never deleted; the only update is one supersede (superseded_at and the
--   recalculation reference, nothing else);
-- * insert: the employee and project are the time entry's, the entry
--   version exists (≤ current) and, for the current version, the duration,
--   work date and task are the entry's; with a salary period: the period is
--   the same employee's, not voided, effective on or before the work date,
--   and cost_usd = round(duration × salary × usd_rate ÷ monthly minutes, 10).
CREATE FUNCTION "chronexa_time_entry_cost_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  keep text[] := ARRAY['superseded_at', 'superseded_by_recalculation_id'];
  e record;
  c record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Financial records cannot be deleted'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.superseded_at IS NOT NULL OR NEW.superseded_at IS NULL
       OR (to_jsonb(NEW) - keep) IS DISTINCT FROM (to_jsonb(OLD) - keep) THEN
      RAISE EXCEPTION 'A cost snapshot cannot be changed, only superseded once'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.superseded_at IS NOT NULL THEN
    RAISE EXCEPTION 'A cost snapshot cannot be changed, only superseded once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT te.user_id, te.project_id, te.version, te.duration_minutes, te.work_date, te.task_id INTO e
    FROM "time_entry" te WHERE te.id = NEW.time_entry_id;
  IF e.user_id IS DISTINCT FROM NEW.user_id OR e.project_id IS DISTINCT FROM NEW.project_id
     OR NEW.entry_version > e.version
     OR (NEW.entry_version = e.version
         AND (NEW.duration_minutes IS DISTINCT FROM e.duration_minutes
              OR NEW.work_date IS DISTINCT FROM e.work_date
              OR NEW.task_id IS DISTINCT FROM e.task_id)) THEN
    RAISE EXCEPTION 'A cost snapshot does not match its time entry or salary period'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cost_rate_id IS NOT NULL THEN
    SELECT r.user_id, r.effective_from, r.voided_at, r.monthly_salary, r.usd_rate, r.monthly_minutes
      INTO c FROM "employee_cost_rate" r WHERE r.id = NEW.cost_rate_id;
    IF c.user_id IS DISTINCT FROM NEW.user_id OR c.voided_at IS NOT NULL
       OR c.effective_from > NEW.work_date
       OR NEW.cost_usd IS DISTINCT FROM
          round(NEW.duration_minutes * c.monthly_salary * c.usd_rate / c.monthly_minutes, 10) THEN
      RAISE EXCEPTION 'A cost snapshot does not match its time entry or salary period'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "time_entry_cost_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "time_entry_cost"
  FOR EACH ROW EXECUTE FUNCTION "chronexa_time_entry_cost_guard"();
--> statement-breakpoint

-- ---------------------------------------------------------------- no truncate

CREATE TRIGGER "finance_currency_no_truncate" BEFORE TRUNCATE ON "finance_currency"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_finance_no_truncate" BEFORE TRUNCATE ON "project_finance"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "project_rate_period_no_truncate" BEFORE TRUNCATE ON "project_rate_period"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "task_price_no_truncate" BEFORE TRUNCATE ON "task_price"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "finance_fee_rule_no_truncate" BEFORE TRUNCATE ON "finance_fee_rule"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "finance_transaction_no_truncate" BEFORE TRUNCATE ON "finance_transaction"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "employee_cost_rate_no_truncate" BEFORE TRUNCATE ON "employee_cost_rate"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "finance_cost_recalculation_no_truncate" BEFORE TRUNCATE ON "finance_cost_recalculation"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
--> statement-breakpoint
CREATE TRIGGER "time_entry_cost_no_truncate" BEFORE TRUNCATE ON "time_entry_cost"
  FOR EACH STATEMENT EXECUTE FUNCTION "chronexa_finance_no_truncate"();
