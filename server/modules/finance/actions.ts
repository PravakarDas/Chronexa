"use server";

// Server Actions for Finance (Batch 1). Thin adapters: every rule lives in
// the services, which authorise the actor, the record scope and the field
// groups themselves. Direct calls with forged ids or fields get the same
// checks. Disabled module → every action is refused by the registry.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import {
  createFeeRule,
  deactivateFeeRule,
  listFeeRules,
  previewFees,
} from "./fee-service";
import {
  correctTransaction,
  getTransaction,
  listTransactions,
  recordExemption,
  recordPayment,
  recordRefund,
  voidTransaction,
} from "./ledger-service";
import {
  addRatePeriod,
  changeFinancePricing,
  listCurrencies,
  listRatePeriods,
  setCurrencyActive,
  setProjectFinanceSettings,
  setTaskPrice,
  voidRatePeriod,
} from "./pricing-service";
import { projectFinanceSummary } from "./valuation-service";

function refresh() {
  revalidatePath("/finance", "layout");
  revalidatePath("/projects", "layout");
  revalidatePath("/dashboard");
}

async function run<T>(
  fn: Parameters<typeof runAction<T>>[0],
): Promise<ActionResult<T>> {
  return runAction(async (actor) => {
    const r = await fn(actor);
    refresh();
    return r;
  });
}

// ---------------------------------------------------------------- currencies and pricing

export async function listFinanceCurrenciesAction() {
  return runAction((a) => listCurrencies(a));
}
export async function setFinanceCurrencyActiveAction(input: unknown) {
  return run((a) => setCurrencyActive(a, input));
}
export async function setProjectFinanceSettingsAction(input: unknown) {
  return run((a) => setProjectFinanceSettings(a, input));
}
export async function changeFinancePricingAction(input: unknown) {
  return run((a) => changeFinancePricing(a, input));
}
export async function addRatePeriodAction(input: unknown) {
  return run((a) => addRatePeriod(a, input));
}
export async function voidRatePeriodAction(input: unknown) {
  return run((a) => voidRatePeriod(a, input));
}
export async function listRatePeriodsAction(input: unknown) {
  return runAction((a) => listRatePeriods(a, input));
}
export async function setTaskPriceAction(input: unknown) {
  return run((a) => setTaskPrice(a, input));
}
export async function projectFinanceSummaryAction(input: unknown) {
  return runAction((a) => projectFinanceSummary(a, input));
}

// ---------------------------------------------------------------- fees

export async function createFeeRuleAction(input: unknown) {
  return run((a) => createFeeRule(a, input));
}
export async function deactivateFeeRuleAction(input: unknown) {
  return run((a) => deactivateFeeRule(a, input));
}
export async function listFeeRulesAction(input: { includeInactive?: boolean }) {
  return runAction((a) =>
    listFeeRules(a, { includeInactive: input?.includeInactive === true }),
  );
}
export async function previewFeesAction(input: unknown) {
  return runAction((a) => previewFees(a, input));
}

// ---------------------------------------------------------------- ledger

export async function recordPaymentAction(input: unknown) {
  return run((a) => recordPayment(a, input));
}
export async function recordRefundAction(input: unknown) {
  return run((a) => recordRefund(a, input));
}
export async function recordExemptionAction(input: unknown) {
  return run((a) => recordExemption(a, input));
}
export async function voidTransactionAction(input: unknown) {
  return run((a) => voidTransaction(a, input));
}
export async function correctTransactionAction(input: unknown) {
  return run((a) => correctTransaction(a, input));
}
export async function listTransactionsAction(input: unknown) {
  return runAction((a) => listTransactions(a, input));
}
export async function getTransactionAction(input: unknown) {
  return runAction((a) => getTransaction(a, input));
}
