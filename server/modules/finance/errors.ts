// Translation of the migration 0014 guard messages and finance constraints
// into friendly AppErrors. No message contains an amount, a name or an id,
// so a refusal reveals nothing the actor cannot see (refund limits say
// "exceeds", never by how much).
import "server-only";
import { AppError, conflict, forbidden } from "@/server/core/authz/errors";
import { rethrowProjectError } from "../projects/repository";
import { taskGuardError } from "../tasks/errors";
import { FINANCE_DB_MESSAGES as M } from "./constants";

export const FINANCE_GUARD_MESSAGES: Readonly<Record<string, string>> = {
  [M.noDelete]: "Financial records are never deleted. Void the record instead.",
  [M.noTruncate]: "Financial records are never deleted.",
  [M.isolation]: "Another change happened at the same time. Please try again.",
  [M.archivedClient]:
    "This project's client is archived, so its financial records are read-only. Restore the client first.",
  [M.archivedProject]:
    "This project is archived, so its financial records are read-only. Restore the project first.",
  [M.version]: "This record was changed by someone else. Reload and try again.",
  [M.identity]: "The project of a financial record cannot change.",
  [M.immutable]:
    "Recorded financial entries cannot be changed. Void the entry and record a correction instead.",
  [M.voided]: "This record is voided and cannot be changed.",
  [M.futureDate]: "A transaction cannot be dated in the future.",
  [M.refundTarget]:
    "A refund must belong to an active payment of the same project, in the payment's currency.",
  [M.refundDate]: "A refund cannot be dated before its payment.",
  [M.refundLimit]:
    "The refund exceeds what can still be refunded for this payment.",
  [M.voidWithRefunds]:
    "This payment has active refunds. Void the refunds first.",
  [M.replacement]: "This correction is not valid. Reload and try again.",
  [M.salaryReplacement]: "This correction is not valid. Reload and try again.",
  [M.contractCurrency]:
    "This project was changed meanwhile. Reload and try again.",
  [M.pricingThroughFinance]:
    "This project has financial records, so its pricing can only be changed in Finance.",
  [M.pricingCurrency]:
    "The contract currency cannot change while financial records use another currency.",
  [M.recalculationImmutable]: "Cost recalculations cannot be changed.",
  [M.costImmutable]: "Cost snapshots cannot be changed.",
  [M.costMismatch]: "This cost snapshot is not valid. Reload and try again.",
};

/** Constraint → message (no values in any message). */
const CONSTRAINT_MESSAGES: Readonly<Record<string, string>> = {
  finance_transaction_amounts_ck:
    "Amounts must be greater than zero, and fees cannot exceed the amount received.",
  finance_transaction_settled_ck:
    "In the contract currency, the credited amount must equal the amount.",
  finance_transaction_rate_ck:
    "Enter a valid USD rate (USD amounts use a rate of exactly 1).",
  finance_transaction_kind_ck: "These values do not fit this kind of record.",
  finance_transaction_text_ck: "References and notes cannot be blank.",
  finance_transaction_void_ck: "A void needs a reason.",
  finance_transaction_task_fk: "Choose a task of the project.",
  finance_transaction_marketplace_fk: "Choose a valid marketplace.",
  finance_transaction_payment_method_fk: "Choose a valid payment method.",
  finance_fee_rule_kind_ck:
    "Marketplace fees use marketplaces and the gross amount; processing fees use payment methods.",
  finance_fee_rule_values_ck:
    "A fee needs a percentage (0–100) or a fixed amount with its currency.",
  finance_fee_rule_task_ck: "A task fee rule needs its project.",
  finance_fee_rule_task_fk: "Choose a task of the project.",
  finance_fee_rule_marketplace_fk: "Choose a valid marketplace.",
  finance_fee_rule_payment_method_fk: "Choose a valid payment method.",
  project_rate_period_amount_ck: "A rate must be greater than zero.",
  project_rate_period_month_ck:
    "A monthly amount changes from the first day of a month.",
  project_finance_months_ck:
    "Billing months start on the first day, and the last month is not before the first.",
  project_finance_rate_ck: "A USD rate must be greater than zero.",
  task_price_amount_ck: "A task price cannot be negative.",
  task_price_task_fk: "Choose a task of the project.",
  employee_cost_rate_values_ck:
    "Enter a salary of zero or more, the standard monthly minutes and a USD rate (exactly 1 for USD).",
  finance_cost_recalculation_ck:
    "A recalculation needs a reason and a valid date range.",
  finance_currency_usd_active_ck:
    "USD is the reporting currency and stays active.",
};

type PgErrorFields = { code?: string; constraint?: string; message?: string };

function pgFields(e: unknown): PgErrorFields {
  const c = (e as { cause?: PgErrorFields })?.cause;
  const d = e as PgErrorFields;
  const pg = c?.code ? c : d;
  return { code: pg?.code, constraint: pg?.constraint, message: pg?.message };
}

/** True when `e` is the unique violation of the idempotency key. */
export function isRequestIdConflict(e: unknown): boolean {
  const { code, constraint } = pgFields(e);
  return code === "23505" && constraint === "finance_transaction_request_uq";
}

const CONCURRENT =
  "Another change happened at the same time. Reload and try again.";

/** The friendly AppError for a finance message or constraint, or null. */
export function financeGuardError(e: unknown): AppError | null {
  if (e instanceof AppError) return e;
  const { code, constraint, message } = pgFields(e);
  if (message !== undefined && Object.hasOwn(FINANCE_GUARD_MESSAGES, message)) {
    const text = FINANCE_GUARD_MESSAGES[message];
    return code === "42501" ? forbidden(text) : conflict(text);
  }
  if (
    constraint !== undefined &&
    Object.hasOwn(CONSTRAINT_MESSAGES, constraint)
  ) {
    return conflict(CONSTRAINT_MESSAGES[constraint]);
  }
  if (code === "23505") {
    switch (constraint) {
      case "project_rate_period_active_uq":
        return conflict("A rate already starts on that date. Void it first.");
      case "finance_fee_rule_active_uq":
        return conflict(
          "An active rule with the same scope already starts on that date. Deactivate it first.",
        );
      case "employee_cost_rate_active_uq":
        return conflict(
          "A salary period already starts on that date. Correct it instead.",
        );
      case "time_entry_cost_current_uq":
      case "finance_currency_pkey":
      case "project_finance_pkey":
      case "task_price_pkey":
      case "finance_transaction_replaced_by_uq":
        return conflict(CONCURRENT);
    }
  }
  if (code === "22003") {
    return conflict("The amount is too large.");
  }
  return null;
}

/**
 * Translates any error of a finance transaction: AppErrors pass through,
 * finance messages first, then task and project messages (which the locks
 * may raise), then the generic translation (deadlocks and serialisation
 * failures become a retryable conflict; no database details).
 */
export function rethrowFinanceError(e: unknown): never {
  const err = financeGuardError(e);
  if (err) throw err;
  const taskErr = taskGuardError(e);
  if (taskErr) throw taskErr;
  rethrowProjectError(e);
}
