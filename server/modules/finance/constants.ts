// Finance constants. Pure data: safe to import from client components.

export const NOTES_MAX = 2000;
export const REASON_MAX = 500;
export const REFERENCE_MAX = 200;

/** Ledger rows per page. */
export const FINANCE_PAGE_SIZE = 50;
/** Activity rows per page. */
export const FINANCE_ACTIVITY_PAGE_SIZE = 25;

/** Cost synchronisation: pages of time entries handled by one request. */
export const COST_SYNC_PAGES = 20;
/** Most time entries one recalculation may cover (one transaction). */
export const COST_RECALCULATION_MAX_ENTRIES = 20_000;

/** Projects per page of the project finance report. */
export const PROJECT_REPORT_PAGE_SIZE = 25;
/** Groups per page of grouped reports. */
export const REPORT_PAGE_SIZE = 50;
/** Longest report range in days; yearly summaries may cover ten years. */
export const REPORT_MAX_DAYS = 366;
export const YEARLY_REPORT_MAX_DAYS = 3_660;

/** FX rates: numeric(18,12), so at most 6 integer digits and 12 decimals. */
export const RATE_MAX_INTEGER_DIGITS = 6;
export const RATE_MAX_DECIMALS = 12;

/** Standard monthly working minutes: at most 31 days × 24 hours. */
export const MAX_MONTHLY_MINUTES = 44_640;

/** Settlement status of a project (derived; never stored). */
export const SETTLEMENT_STATUSES = [
  "not_set",
  "not_billable",
  "unpaid",
  "partially_paid",
  "paid",
  "overpaid",
  "exempted",
] as const;
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];

export const SETTLEMENT_LABELS: Readonly<Record<SettlementStatus, string>> = {
  not_set: "Not set",
  not_billable: "Not billable",
  unpaid: "Unpaid",
  partially_paid: "Partially paid",
  paid: "Paid",
  overpaid: "Overpaid",
  exempted: "Exempted",
};

/**
 * Why a figure is not complete. Codes only: they never name, count or
 * identify records the viewer cannot see.
 */
export const INCOMPLETE_REASONS = {
  /** No pricing, or no agreed amount or rate. */
  priceNotSet: "price_not_set",
  /** Monthly: no billing start month. */
  billingMonthsNotSet: "billing_months_not_set",
  /** A visible, not cancelled task in the priced tree has no price. */
  taskPriceMissing: "task_price_missing",
  /** A task price in another currency than the contract. */
  currencyMismatch: "currency_mismatch",
  /** The viewer cannot see every task of the project (or Tasks is disabled). */
  tasksRestricted: "tasks_restricted",
  /** The viewer cannot read the billable time of every entry. */
  timeRestricted: "time_restricted",
  /** The viewer cannot read the project's pricing. */
  pricingRestricted: "pricing_restricted",
  /** Non-USD contract without a contract USD rate. */
  contractRateMissing: "contract_rate_missing",
  /** Time without a cost snapshot (synchronise costs). */
  costMissing: "cost_missing",
  /** Only an older version of an entry has a cost snapshot (synchronise). */
  costStale: "cost_stale",
  /** Time without a salary period on its work date (never zero). */
  costUnknown: "cost_unknown",
  /** Costs are never allocated to marketplaces or payment methods (D24). */
  costNotAllocated: "cost_not_allocated",
  /** The viewer cannot read revenue, fees or costs (profit needs all). */
  revenueRestricted: "revenue_restricted",
  feesRestricted: "fees_restricted",
  costsRestricted: "costs_restricted",
} as const;
export type IncompleteReason =
  (typeof INCOMPLETE_REASONS)[keyof typeof INCOMPLETE_REASONS];

/** Warning codes of ledger writes (confirmed by the user, never blocking). */
export const LEDGER_WARNINGS = {
  /** A visible, active payment with the same method and reference exists. */
  duplicateReference: "duplicate_reference",
  /** The payment would settle more than the amount due (credit). */
  overpayment: "overpayment",
} as const;
export type LedgerWarning =
  (typeof LEDGER_WARNINGS)[keyof typeof LEDGER_WARNINGS];

/**
 * Exact messages raised by the migration 0014 guards (custom SQL appended
 * after `pnpm db:generate --name finance`). errors.ts translates them; a
 * test checks that the migration raises every one.
 */
export const FINANCE_DB_MESSAGES = {
  noDelete: "Financial records cannot be deleted",
  noTruncate: "Financial records cannot be truncated",
  isolation:
    "Financial records can only be changed in a READ COMMITTED transaction",
  archivedClient: "Financial records of an archived client are read-only",
  archivedProject: "Financial records of an archived project are read-only",
  version: "A financial record's version must increase by exactly one",
  identity:
    "The project and creation details of a financial record never change",
  immutable: "A recorded financial entry cannot be changed, only voided",
  voided: "A voided financial entry cannot be changed",
  futureDate: "A financial transaction cannot be dated in the future",
  refundTarget:
    "A refund must belong to an active payment of the same project, currency and task",
  refundDate: "A refund cannot be dated before its payment",
  refundLimit:
    "Refunds cannot exceed the payment amount, settled amount or fees",
  voidWithRefunds: "A payment with active refunds cannot be voided",
  replacement:
    "A correction must be replaced by a new record of the same kind and project",
  salaryReplacement:
    "A salary correction must be replaced by a new period of the same employee",
  contractCurrency:
    "A financial record must use the contract currency of its project",
  pricingThroughFinance:
    "Pricing of a project with financial records changes only through Finance",
  pricingCurrency:
    "The contract currency cannot change while financial records use another currency",
  recalculationImmutable: "A cost recalculation cannot be changed",
  costImmutable: "A cost snapshot cannot be changed, only superseded once",
  costMismatch:
    "A cost snapshot does not match its time entry or salary period",
} as const;
