// Finance & Payment Management (Day 8–9). Plan and approved decisions:
// docs/plans/finance.md. Rules: docs/BUSINESS_RULES.md ("Finance").
//
// Storage rules:
// - Money is numeric(19,4) (15 integer digits, validated per currency with
//   lib/currency.ts, never rounded on input, never a float). FX rates are
//   numeric(18,12) "USD per one unit of the original currency" (USD = 1).
//   Percentages are numeric(7,4), 0–100.
// - USD values of ledger rows are generated columns, rounded once per value
//   to cents (half away from zero = half up for positive amounts), so every
//   total is a plain sum of stored values and reconciles exactly.
// - Nothing financial is deleted. Ledger rows, fee rules, rate periods and
//   salary periods are immutable once written; corrections are a final void
//   (with a reason) plus, where needed, a linked replacement written in the
//   same transaction (judged by xmin, as for time entries).
// - Missing is never zero: nullable amounts mean "not set".
// - project_pricing (Projects) stays the one source of the pricing model,
//   contract currency and base rate. Finance adds dated rate changes, task
//   prices and settings next to it.
//
// Database guards (migration 0014, custom SQL; docs/DATABASE.md "Finance
// (migration 0014)") enforce immutability, void rules, refund limits,
// replacement integrity, archive read-only and isolation for every caller.
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "../../../db/schema";
import { employee } from "../access/schema";
import { project } from "../projects/schema";
import { referenceItem } from "../reference-data/schema";
import { task } from "../tasks/schema";
import { timeEntry } from "../timesheets/schema";

export const financeTransactionKind = pgEnum("finance_transaction_kind", [
  "payment",
  "refund",
  "exemption",
]);
export type FinanceTransactionKind =
  (typeof financeTransactionKind.enumValues)[number];

export const financeFeeKind = pgEnum("finance_fee_kind", [
  "marketplace",
  "processing",
]);
export type FinanceFeeKind = (typeof financeFeeKind.enumValues)[number];

export const financeFeeBasis = pgEnum("finance_fee_basis", [
  "gross",
  "after_marketplace_fee",
]);
export type FinanceFeeBasis = (typeof financeFeeBasis.enumValues)[number];

/** Which project_pricing amount a dated rate change replaces. */
export const projectRateKind = pgEnum("project_rate_kind", [
  "hourly_rate",
  "monthly_amount",
]);
export type ProjectRateKind = (typeof projectRateKind.enumValues)[number];

const money = (name: string) => numeric(name, { precision: 19, scale: 4 });
const fxRate = (name: string) => numeric(name, { precision: 18, scale: 12 });

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
};

const actorColumns = {
  createdBy: uuid("created_by").references(() => user.id, {
    onDelete: "set null",
  }),
  updatedBy: uuid("updated_by").references(() => user.id, {
    onDelete: "set null",
  }),
};

const voidColumns = {
  voidedAt: timestamp("voided_at", { withTimezone: true }),
  voidedBy: uuid("voided_by").references(() => user.id, {
    onDelete: "set null",
  }),
  // Internal; never written to the audit log.
  voidReason: varchar("void_reason", { length: 500 }),
};

const voidCheck = (
  name: string,
  t: { voidedAt: unknown; voidReason: unknown },
) =>
  check(
    name,
    sql`(${t.voidedAt} is null) = (${t.voidReason} is null) and (${t.voidReason} is null or length(trim(${t.voidReason})) > 0)`,
  );

// ---------------------------------------------------------------- currencies

/**
 * ISO 4217 codes (lib/currency.ts) that may be chosen for NEW financial
 * records. Only codes ever activated have a row; the ISO list itself is
 * never copied. USD (the reporting currency) is seeded by the migration and
 * can never be deactivated. Inactive codes stay readable on old records.
 */
export const financeCurrency = pgTable(
  "finance_currency",
  {
    code: char("code", { length: 3 }).primaryKey(),
    isActive: boolean("is_active").default(true).notNull(),
    version: integer("version").default(1).notNull(),
    ...actorColumns,
    ...timestamps,
  },
  (t) => [
    check("finance_currency_code_format_ck", sql`${t.code} ~ '^[A-Z]{3}$'`),
    check(
      "finance_currency_usd_active_ck",
      sql`${t.code} <> 'USD' or ${t.isActive}`,
    ),
    check("finance_currency_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- project settings

/**
 * Finance settings of one project, and the per-project lock row: every
 * Finance write of a project takes this row FOR UPDATE first (created on
 * first use), so ledger writes, overpayment confirmations and pricing
 * changes of one project are serialised. A pricing change made through
 * Finance also updates it, which is how the project_pricing guard knows the
 * change came through Finance (xmin).
 */
export const projectFinance = pgTable(
  "project_finance",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => project.id, { onDelete: "restrict" }),
    // Monthly pricing: first day of the first billed month, and optionally
    // of the last one (inclusive). Never prorated.
    billingStartMonth: date("billing_start_month", { mode: "string" }),
    billingEndMonth: date("billing_end_month", { mode: "string" }),
    // When an authorised user last confirmed the billing months; after a
    // reopening, billing stays at the last closing month until confirmed.
    billingConfirmedAt: timestamp("billing_confirmed_at", {
      withTimezone: true,
    }),
    // Current valuation of the contract in USD (USD per one contract
    // currency unit). Versioned and audited; never applied to cash.
    contractUsdRate: fxRate("contract_usd_rate"),
    version: integer("version").default(1).notNull(),
    ...actorColumns,
    ...timestamps,
  },
  (t) => [
    check(
      "project_finance_months_ck",
      sql`(${t.billingStartMonth} is null or extract(day from ${t.billingStartMonth}) = 1)
        and (${t.billingEndMonth} is null or extract(day from ${t.billingEndMonth}) = 1)
        and (${t.billingEndMonth} is null or (${t.billingStartMonth} is not null and ${t.billingEndMonth} >= ${t.billingStartMonth}))`,
    ),
    check(
      "project_finance_rate_ck",
      sql`${t.contractUsdRate} is null or ${t.contractUsdRate} > 0`,
    ),
    check("project_finance_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- rate periods

/**
 * A change of the hourly rate or monthly amount from a date. The
 * project_pricing value is the rate from the start until the first period;
 * on a date, the period with the latest effective_from on or before it
 * wins. Hourly rates and monthly amounts are separate kinds; only the kind
 * of the current model is used. Immutable; corrected by voiding.
 */
export const projectRatePeriod = pgTable(
  "project_rate_period",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    rateKind: projectRateKind("rate_kind").notNull(),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    amount: money("amount").notNull(),
    currencyCode: char("currency_code", { length: 3 }).notNull(),
    ...voidColumns,
    version: integer("version").default(1).notNull(),
    ...actorColumns,
    ...timestamps,
  },
  (t) => [
    uniqueIndex("project_rate_period_active_uq")
      .on(t.projectId, t.rateKind, t.effectiveFrom)
      .where(sql`${t.voidedAt} is null`),
    index("project_rate_period_project_idx").on(t.projectId),
    check("project_rate_period_amount_ck", sql`${t.amount} > 0`),
    check(
      "project_rate_period_month_ck",
      sql`${t.rateKind} <> 'monthly_amount' or extract(day from ${t.effectiveFrom}) = 1`,
    ),
    check(
      "project_rate_period_currency_ck",
      sql`${t.currencyCode} ~ '^[A-Z]{3}$'`,
    ),
    voidCheck("project_rate_period_void_ck", t),
    check("project_rate_period_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- task prices

/**
 * The agreed price of a task in a task-based project. null = not set
 * (cleared), 0 = an explicit zero. Keeps its own currency; a currency that
 * differs from the contract currency is never combined (the total is
 * partial). History in the audit log.
 */
export const taskPrice = pgTable(
  "task_price",
  {
    taskId: uuid("task_id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    amount: money("amount"),
    currencyCode: char("currency_code", { length: 3 }).notNull(),
    version: integer("version").default(1).notNull(),
    ...actorColumns,
    ...timestamps,
  },
  (t) => [
    foreignKey({
      name: "task_price_task_fk",
      columns: [t.projectId, t.taskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    index("task_price_project_idx").on(t.projectId),
    check("task_price_amount_ck", sql`${t.amount} is null or ${t.amount} >= 0`),
    check("task_price_currency_ck", sql`${t.currencyCode} ~ '^[A-Z]{3}$'`),
    check("task_price_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- fee rules

/**
 * Default fee rules. Marketplace fees are keyed by marketplace, processing
 * fees by payment method; either may be narrowed to a project, or to a task
 * of that project. Precedence (most specific first): task, project, then
 * marketplace/method, then global; at one level a rule naming the
 * marketplace/method beats one that does not; then the latest
 * effective_from on or before the payment date. Two active rules can never
 * tie (unique index over every dimension, nulls compared as equal).
 * Immutable: changing a rule = deactivating it and adding a new one, so a
 * recorded payment's rule reference is its snapshot.
 */
export const financeFeeRule = pgTable(
  "finance_fee_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: financeFeeKind("kind").notNull(),
    marketplaceId: uuid("marketplace_id"),
    marketplaceCategory: varchar("marketplace_category", { length: 40 })
      .default("marketplace")
      .notNull(),
    paymentMethodId: uuid("payment_method_id"),
    paymentMethodCategory: varchar("payment_method_category", { length: 40 })
      .default("payment_method")
      .notNull(),
    projectId: uuid("project_id").references(() => project.id, {
      onDelete: "restrict",
    }),
    taskId: uuid("task_id"),
    basis: financeFeeBasis("basis").default("gross").notNull(),
    percent: numeric("percent", { precision: 7, scale: 4 }),
    fixedAmount: money("fixed_amount"),
    fixedCurrency: char("fixed_currency", { length: 3 }),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
    deactivatedBy: uuid("deactivated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    version: integer("version").default(1).notNull(),
    ...actorColumns,
    ...timestamps,
  },
  (t) => [
    foreignKey({
      name: "finance_fee_rule_marketplace_fk",
      columns: [t.marketplaceId, t.marketplaceCategory],
      foreignColumns: [referenceItem.id, referenceItem.category],
    }).onDelete("restrict"),
    foreignKey({
      name: "finance_fee_rule_payment_method_fk",
      columns: [t.paymentMethodId, t.paymentMethodCategory],
      foreignColumns: [referenceItem.id, referenceItem.category],
    }).onDelete("restrict"),
    foreignKey({
      name: "finance_fee_rule_task_fk",
      columns: [t.projectId, t.taskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    uniqueIndex("finance_fee_rule_active_uq")
      .on(
        t.kind,
        sql`coalesce(${t.marketplaceId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        sql`coalesce(${t.paymentMethodId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        sql`coalesce(${t.projectId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        sql`coalesce(${t.taskId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        t.effectiveFrom,
      )
      .where(sql`${t.deactivatedAt} is null`),
    index("finance_fee_rule_project_idx").on(t.projectId),
    check(
      "finance_fee_rule_categories_ck",
      sql`${t.marketplaceCategory} = 'marketplace' and ${t.paymentMethodCategory} = 'payment_method'`,
    ),
    check(
      "finance_fee_rule_kind_ck",
      sql`(${t.kind} = 'marketplace' and ${t.paymentMethodId} is null and ${t.basis} = 'gross')
       or (${t.kind} = 'processing' and ${t.marketplaceId} is null)`,
    ),
    check(
      "finance_fee_rule_task_ck",
      sql`${t.taskId} is null or ${t.projectId} is not null`,
    ),
    check(
      "finance_fee_rule_values_ck",
      sql`(${t.percent} is not null or ${t.fixedAmount} is not null)
        and (${t.percent} is null or ${t.percent} between 0 and 100)
        and (${t.fixedAmount} is null or ${t.fixedAmount} >= 0)
        and ((${t.fixedAmount} is null) = (${t.fixedCurrency} is null))
        and (${t.fixedCurrency} is null or ${t.fixedCurrency} ~ '^[A-Z]{3}$')`,
    ),
    check("finance_fee_rule_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- ledger

/**
 * The ledger: payments received, refunds of a payment, and exemptions
 * (an authorised waiver of part or all of the outstanding balance).
 *
 * - amount/currency: as received (payment, refund) or waived (exemption,
 *   always in the contract currency). Always > 0; a refund is a separate
 *   positive record linked to its payment.
 * - usd_rate: USD per one unit of `currency` on that transaction (USD = 1;
 *   null for exemptions). USD values are generated and rounded to cents.
 * - contract_currency / settled_amount: the project's contract currency at
 *   the time, and the amount credited (or, for a refund, debited) in it.
 *   Equal to `amount` when the currencies match; explicitly entered or
 *   confirmed otherwise. Outstanding is calculated from settled amounts.
 * - fees: in the payment currency. On a payment, the fees deducted
 *   (`*_calculated` = what the rule gave, null when entered manually;
 *   `*_rule_id` = the immutable rule used); on a refund, the fees returned.
 * - task_id: optional attribution of a payment to one task (task fee
 *   overrides); a refund keeps its payment's task. Never distributed.
 * - Immutable: only a final void (with a reason) and, for corrections, a
 *   link to the replacement inserted in the same transaction.
 */
export const financeTransaction = pgTable(
  "finance_transaction",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    taskId: uuid("task_id"),
    kind: financeTransactionKind("kind").notNull(),
    // Company-timezone date of the transaction; never in the future.
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    currencyCode: char("currency_code", { length: 3 }).notNull(),
    amount: money("amount").notNull(),
    usdRate: fxRate("usd_rate"),
    amountUsd: numeric("amount_usd").generatedAlwaysAs(
      sql`round(amount * usd_rate, 2)`,
    ),
    contractCurrency: char("contract_currency", { length: 3 }).notNull(),
    settledAmount: money("settled_amount").notNull(),
    marketplaceId: uuid("marketplace_id"),
    marketplaceCategory: varchar("marketplace_category", { length: 40 })
      .default("marketplace")
      .notNull(),
    paymentMethodId: uuid("payment_method_id"),
    paymentMethodCategory: varchar("payment_method_category", { length: 40 })
      .default("payment_method")
      .notNull(),
    marketplaceFee: money("marketplace_fee").default("0").notNull(),
    marketplaceFeeCalculated: money("marketplace_fee_calculated"),
    marketplaceFeeRuleId: uuid("marketplace_fee_rule_id").references(
      () => financeFeeRule.id,
      { onDelete: "restrict" },
    ),
    marketplaceFeeUsd: numeric("marketplace_fee_usd").generatedAlwaysAs(
      sql`round(marketplace_fee * usd_rate, 2)`,
    ),
    processingFee: money("processing_fee").default("0").notNull(),
    processingFeeCalculated: money("processing_fee_calculated"),
    processingFeeRuleId: uuid("processing_fee_rule_id").references(
      () => financeFeeRule.id,
      { onDelete: "restrict" },
    ),
    processingFeeUsd: numeric("processing_fee_usd").generatedAlwaysAs(
      sql`round(processing_fee * usd_rate, 2)`,
    ),
    refundOfId: uuid("refund_of_id"),
    // Field group finance.references. Never in the future client portal.
    transactionReference: varchar("transaction_reference", { length: 200 }),
    // Internal; never written to the audit log (change markers only).
    notes: varchar("notes", { length: 2000 }),
    // Exemptions: why the balance is waived. Internal; never audited as text.
    reason: varchar("reason", { length: 500 }),
    // Idempotency: one record per creator and request id; request_hash is
    // the SHA-256 of the normalised request.
    clientRequestId: uuid("client_request_id").notNull(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    ...voidColumns,
    replacedById: uuid("replaced_by_id"),
    version: integer("version").default(1).notNull(),
    ...actorColumns,
    ...timestamps,
  },
  (t) => [
    foreignKey({
      name: "finance_transaction_task_fk",
      columns: [t.projectId, t.taskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "finance_transaction_marketplace_fk",
      columns: [t.marketplaceId, t.marketplaceCategory],
      foreignColumns: [referenceItem.id, referenceItem.category],
    }).onDelete("restrict"),
    foreignKey({
      name: "finance_transaction_payment_method_fk",
      columns: [t.paymentMethodId, t.paymentMethodCategory],
      foreignColumns: [referenceItem.id, referenceItem.category],
    }).onDelete("restrict"),
    foreignKey({
      name: "finance_transaction_refund_of_fk",
      columns: [t.refundOfId],
      foreignColumns: [t.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "finance_transaction_replaced_by_fk",
      columns: [t.replacedById],
      foreignColumns: [t.id],
    }).onDelete("restrict"),
    uniqueIndex("finance_transaction_request_uq").on(
      t.createdBy,
      t.clientRequestId,
    ),
    uniqueIndex("finance_transaction_replaced_by_uq")
      .on(t.replacedById)
      .where(sql`${t.replacedById} is not null`),
    index("finance_transaction_project_date_idx").on(t.projectId, t.occurredOn),
    index("finance_transaction_date_idx").on(t.occurredOn),
    index("finance_transaction_refund_of_idx")
      .on(t.refundOfId)
      .where(sql`${t.refundOfId} is not null`),
    index("finance_transaction_reference_idx")
      .on(t.paymentMethodId, sql`lower(${t.transactionReference})`)
      .where(
        sql`${t.voidedAt} is null and ${t.transactionReference} is not null`,
      ),
    index("finance_transaction_marketplace_idx").on(t.marketplaceId),
    check(
      "finance_transaction_categories_ck",
      sql`${t.marketplaceCategory} = 'marketplace' and ${t.paymentMethodCategory} = 'payment_method'`,
    ),
    check(
      "finance_transaction_currency_ck",
      sql`${t.currencyCode} ~ '^[A-Z]{3}$' and ${t.contractCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "finance_transaction_amounts_ck",
      sql`${t.amount} > 0 and ${t.settledAmount} > 0
        and ${t.marketplaceFee} >= 0 and ${t.processingFee} >= 0
        and (${t.marketplaceFeeCalculated} is null or ${t.marketplaceFeeCalculated} >= 0)
        and (${t.processingFeeCalculated} is null or ${t.processingFeeCalculated} >= 0)
        and ${t.marketplaceFee} + ${t.processingFee} <= ${t.amount}`,
    ),
    check(
      "finance_transaction_settled_ck",
      sql`${t.currencyCode} <> ${t.contractCurrency} or ${t.settledAmount} = ${t.amount}`,
    ),
    check(
      "finance_transaction_rate_ck",
      sql`(${t.usdRate} is null or (${t.usdRate} > 0 and ${t.amount} * ${t.usdRate} < 1000000000000000))
        and (${t.currencyCode} <> 'USD' or ${t.usdRate} is null or ${t.usdRate} = 1)`,
    ),
    check(
      "finance_transaction_kind_ck",
      sql`case ${t.kind}
        when 'payment' then ${t.usdRate} is not null and ${t.refundOfId} is null and ${t.reason} is null
        when 'refund' then ${t.usdRate} is not null and ${t.refundOfId} is not null and ${t.reason} is null
          and ${t.marketplaceFeeCalculated} is null and ${t.processingFeeCalculated} is null
          and ${t.marketplaceFeeRuleId} is null and ${t.processingFeeRuleId} is null
        else ${t.usdRate} is null and ${t.refundOfId} is null
          and ${t.reason} is not null and length(trim(${t.reason})) > 0
          and ${t.currencyCode} = ${t.contractCurrency}
          and ${t.marketplaceId} is null and ${t.paymentMethodId} is null
          and ${t.marketplaceFee} = 0 and ${t.processingFee} = 0
          and ${t.marketplaceFeeCalculated} is null and ${t.processingFeeCalculated} is null
          and ${t.marketplaceFeeRuleId} is null and ${t.processingFeeRuleId} is null
          and ${t.transactionReference} is null
      end`,
    ),
    check(
      "finance_transaction_text_ck",
      sql`(${t.transactionReference} is null or length(trim(${t.transactionReference})) > 0)
        and (${t.notes} is null or length(trim(${t.notes})) > 0)`,
    ),
    check(
      "finance_transaction_request_hash_ck",
      sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`,
    ),
    voidCheck("finance_transaction_void_ck", t),
    check(
      "finance_transaction_replaced_ck",
      sql`${t.replacedById} is null or (${t.voidedAt} is not null and ${t.replacedById} <> ${t.id})`,
    ),
    check("finance_transaction_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- salaries and costs (services: Batch 2)

/**
 * An employee's salary basis from a date: monthly salary in its currency,
 * standard working minutes per month and the manual USD rate. Immutable:
 * a correction voids the period and links a replacement written in the
 * same transaction. Cost snapshots keep referring to the period they used.
 */
export const employeeCostRate = pgTable(
  "employee_cost_rate",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => employee.userId, { onDelete: "restrict" }),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    monthlySalary: money("monthly_salary").notNull(),
    salaryCurrency: char("salary_currency", { length: 3 }).notNull(),
    monthlyMinutes: integer("monthly_minutes").notNull(),
    usdRate: fxRate("usd_rate").notNull(),
    ...voidColumns,
    replacedById: uuid("replaced_by_id"),
    version: integer("version").default(1).notNull(),
    ...actorColumns,
    ...timestamps,
  },
  (t) => [
    foreignKey({
      name: "employee_cost_rate_replaced_by_fk",
      columns: [t.replacedById],
      foreignColumns: [t.id],
    }).onDelete("restrict"),
    uniqueIndex("employee_cost_rate_active_uq")
      .on(t.userId, t.effectiveFrom)
      .where(sql`${t.voidedAt} is null`),
    uniqueIndex("employee_cost_rate_replaced_by_uq")
      .on(t.replacedById)
      .where(sql`${t.replacedById} is not null`),
    check(
      "employee_cost_rate_values_ck",
      sql`${t.monthlySalary} >= 0 and ${t.monthlyMinutes} between 1 and 44640
        and ${t.usdRate} > 0 and ${t.salaryCurrency} ~ '^[A-Z]{3}$'
        and (${t.salaryCurrency} <> 'USD' or ${t.usdRate} = 1)`,
    ),
    voidCheck("employee_cost_rate_void_ck", t),
    check(
      "employee_cost_rate_replaced_ck",
      sql`${t.replacedById} is null or (${t.voidedAt} is not null and ${t.replacedById} <> ${t.id})`,
    ),
    check("employee_cost_rate_version_ck", sql`${t.version} >= 1`),
  ],
);

/**
 * An explicit, authorised re-costing of past time (reason, date range,
 * optionally one employee). Snapshots it replaces are superseded and point
 * here; nothing is repriced without one. Immutable.
 */
export const financeCostRecalculation = pgTable(
  "finance_cost_recalculation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => employee.userId, {
      onDelete: "restrict",
    }),
    fromDate: date("from_date", { mode: "string" }).notNull(),
    toDate: date("to_date", { mode: "string" }).notNull(),
    // Internal; never written to the audit log as text.
    reason: varchar("reason", { length: 500 }).notNull(),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      "finance_cost_recalculation_ck",
      sql`${t.toDate} >= ${t.fromDate} and length(trim(${t.reason})) > 0`,
    ),
  ],
);

/**
 * Developer cost snapshot of one version of one time entry. The basis is
 * the immutable salary period it used (`cost_rate_id`; null = no period
 * covered the work date: cost unknown, never zero). A newer entry version
 * gets a new snapshot that keeps the earlier basis unless the work date
 * changed; an explicit recalculation supersedes snapshots. At most one
 * current (not superseded) snapshot per entry version.
 */
export const timeEntryCost = pgTable(
  "time_entry_cost",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    timeEntryId: uuid("time_entry_id")
      .notNull()
      .references(() => timeEntry.id, { onDelete: "restrict" }),
    entryVersion: integer("entry_version").notNull(),
    userId: uuid("user_id").notNull(),
    projectId: uuid("project_id").notNull(),
    taskId: uuid("task_id"),
    workDate: date("work_date", { mode: "string" }).notNull(),
    durationMinutes: integer("duration_minutes").notNull(),
    costRateId: uuid("cost_rate_id").references(() => employeeCostRate.id, {
      onDelete: "restrict",
    }),
    // duration × salary × usd_rate ÷ monthly minutes, at 10 decimals;
    // totals are rounded once, to cents.
    costUsd: numeric("cost_usd", { precision: 28, scale: 10 }),
    recalculationId: uuid("recalculation_id").references(
      () => financeCostRecalculation.id,
      { onDelete: "restrict" },
    ),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    supersededByRecalculationId: uuid(
      "superseded_by_recalculation_id",
    ).references(() => financeCostRecalculation.id, { onDelete: "restrict" }),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("time_entry_cost_current_uq")
      .on(t.timeEntryId, t.entryVersion)
      .where(sql`${t.supersededAt} is null`),
    index("time_entry_cost_project_idx").on(t.projectId, t.workDate),
    index("time_entry_cost_user_idx").on(t.userId, t.workDate),
    check(
      "time_entry_cost_values_ck",
      sql`${t.entryVersion} >= 1 and ${t.durationMinutes} between 1 and 1440
        and ((${t.costRateId} is null) = (${t.costUsd} is null))
        and (${t.costUsd} is null or ${t.costUsd} >= 0)
        and ((${t.supersededAt} is null) = (${t.supersededByRecalculationId} is null))`,
    ),
  ],
);
