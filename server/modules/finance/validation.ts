// Input validation for Finance. Shapes and exact decimal formats only:
// authorization, scope, currency rules (per currency decimals, active
// currencies) and ledger rules live in the services and the database.
// Amounts stay strings end to end (lib/currency.ts, lib/money.ts).
import { z } from "zod";
import { isIsoDate } from "@/lib/company-time";
import { isCurrencyCode } from "@/lib/currency";
import { NOTES_MAX, REASON_MAX, REFERENCE_MAX } from "./constants";

const uuid = z.string().uuid();
const version = z.number().int().min(1);

const isoDate = z
  .string()
  .trim()
  .refine(isIsoDate, { message: "Enter a valid date (YYYY-MM-DD)." });

/** YYYY-MM, or a date on the first day of a month; returns YYYY-MM-01. */
const month = z
  .string()
  .trim()
  .transform((v, ctx) => {
    const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(v);
    if (!m || !isIsoDate(`${m[1]}-${m[2]}-01`)) {
      ctx.addIssue({ code: "custom", message: "Enter a month (YYYY-MM)." });
      return z.NEVER;
    }
    return `${m[1]}-${m[2]}-01`;
  });

const optional = <T extends z.ZodTypeAny>(s: T) =>
  z
    .union([s, z.literal(""), z.null()])
    .optional()
    .transform(
      (v) => (v === "" || v === undefined ? null : v) as z.output<T> | null,
    );

const currency = z
  .string()
  .trim()
  .toUpperCase()
  .refine(isCurrencyCode, { message: "Choose a valid currency." });

/** A decimal as typed; per-currency checks happen in the services. */
const decimal = z
  .string()
  .trim()
  .regex(/^\d+(?:\.\d+)?$/, "Enter a number using digits and a decimal point.");

const text = (max: number, label: string) =>
  optional(
    z
      .string()
      .trim()
      .min(1)
      .max(max, `${label} can be at most ${max} characters.`),
  );

const requiredText = (max: number, label: string) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required.`)
    .max(max, `${label} can be at most ${max} characters.`);

export const idSchema = uuid;

// ---------------------------------------------------------------- settings

export const currencyActiveSchema = z.object({
  code: currency,
  active: z.boolean(),
  /** null when the currency has never been activated (no row yet). */
  expectedVersion: version.nullable(),
});

export const projectFinanceSettingsSchema = z.object({
  projectId: uuid,
  expectedVersion: version.nullable(),
  billingStartMonth: optional(month),
  billingEndMonth: optional(month),
  contractUsdRate: optional(decimal),
});

export const financePricingSchema = z.object({
  projectId: uuid,
  expectedPricingVersion: version.nullable(),
  pricingModel: z.enum([
    "fixed",
    "hourly",
    "task_based",
    "monthly",
    "free",
    "internal",
    "non_billable",
  ]),
  currencyCode: currency,
  agreedAmount: optional(decimal),
  hourlyRate: optional(decimal),
});

export const ratePeriodSchema = z.object({
  projectId: uuid,
  rateKind: z.enum(["hourly_rate", "monthly_amount"]),
  effectiveFrom: isoDate,
  amount: decimal,
});

export const voidRatePeriodSchema = z.object({
  ratePeriodId: uuid,
  expectedVersion: version,
  reason: requiredText(REASON_MAX, "A reason"),
});

export const taskPriceSchema = z.object({
  taskId: uuid,
  expectedVersion: version.nullable(),
  /** null clears the price (not set); "0" is an explicit zero. */
  amount: optional(decimal),
});

export const projectIdSchema = z.object({ projectId: uuid });

// ---------------------------------------------------------------- fee rules

export const feeRuleSchema = z.object({
  kind: z.enum(["marketplace", "processing"]),
  marketplaceId: optional(uuid),
  paymentMethodId: optional(uuid),
  projectId: optional(uuid),
  taskId: optional(uuid),
  basis: z.enum(["gross", "after_marketplace_fee"]).default("gross"),
  percent: optional(decimal),
  fixedAmount: optional(decimal),
  fixedCurrency: optional(currency),
  effectiveFrom: isoDate,
});

export const deactivateFeeRuleSchema = z.object({
  feeRuleId: uuid,
  expectedVersion: version,
});

export const feePreviewSchema = z.object({
  projectId: uuid,
  taskId: optional(uuid),
  occurredOn: isoDate,
  currencyCode: currency,
  amount: decimal,
  marketplaceId: optional(uuid),
  paymentMethodId: optional(uuid),
});

// ---------------------------------------------------------------- ledger

const ledgerCommon = {
  requestId: uuid,
  occurredOn: isoDate,
  notes: text(NOTES_MAX, "Notes"),
  /** Opaque token from an earlier "needs confirmation" answer. */
  confirmationToken: optional(z.string().max(200)),
};

export const paymentSchema = z.object({
  ...ledgerCommon,
  projectId: uuid,
  taskId: optional(uuid),
  currencyCode: currency,
  amount: decimal,
  usdRate: decimal,
  /** Required when the currency differs from the contract currency. */
  settledAmount: optional(decimal),
  marketplaceId: optional(uuid),
  paymentMethodId: optional(uuid),
  /** Omitted: the rule's amount. Given: the actual fee (manual). */
  marketplaceFee: optional(decimal),
  processingFee: optional(decimal),
  transactionReference: text(REFERENCE_MAX, "The reference"),
});

export const refundSchema = z.object({
  ...ledgerCommon,
  paymentId: uuid,
  amount: decimal,
  usdRate: decimal,
  settledAmount: optional(decimal),
  marketplaceFeeReturned: optional(decimal),
  processingFeeReturned: optional(decimal),
  transactionReference: text(REFERENCE_MAX, "The reference"),
});

export const exemptionSchema = z.object({
  ...ledgerCommon,
  projectId: uuid,
  amount: decimal,
  reason: requiredText(REASON_MAX, "A reason"),
});

export const voidTransactionSchema = z.object({
  transactionId: uuid,
  expectedVersion: version,
  reason: requiredText(REASON_MAX, "A reason"),
});

/** Void + replacement: the replacement has the shape of its kind. */
export const correctTransactionSchema = z.object({
  transactionId: uuid,
  expectedVersion: version,
  reason: requiredText(REASON_MAX, "A reason"),
  replacement: z.record(z.string(), z.unknown()),
});

export const listTransactionsSchema = z.object({
  projectId: optional(uuid),
  kind: optional(z.enum(["payment", "refund", "exemption"])),
  from: optional(isoDate),
  to: optional(isoDate),
  marketplaceId: optional(uuid),
  paymentMethodId: optional(uuid),
  includeVoided: z.boolean().default(false),
  page: z.number().int().min(1).max(10_000).default(1),
});
