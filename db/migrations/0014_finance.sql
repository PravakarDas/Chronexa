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