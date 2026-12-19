// Contract valuation, amounts due, balances and settlement status of a
// project (FN4). Calculated when read, never stored. Every figure is exact
// (calc.ts) and carries its completeness: a partial, restricted or unknown
// figure is never presented as complete, and the reasons are codes that
// reveal no hidden record (task restriction is judged from the viewer's
// scope, never from whether hidden tasks exist).
//
// Terms (docs/plans/finance.md "Formulas"):
//   contract value  fixed: agreed amount; task-based: task price roll-up;
//                   hourly and monthly have no contract value (charges);
//   amount due      fixed: agreed amount; hourly: billable minutes × rate
//                   in force on each work date; monthly: amount in force on
//                   each billed month; task-based: roll-up;
//   settled         Σ payments' settled amounts (contract currency);
//   refunded        Σ refunds' settled amounts;
//   exempted        Σ exemptions;
//   outstanding     due − settled + refunded − exempted (point in time;
//                   never summed across periods); < 0 = overpayment credit.
// Cancelled projects keep their balance (no automatic write-off).
import "server-only";
import { and, eq } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { companyToday } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, grantOf } from "@/server/core/authz/authorize";
import { AppError, notFound } from "@/server/core/authz/errors";
import { canField, maskFields } from "@/server/core/authz/fields";
import { scopeSubject } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { task } from "../tasks/schema";
import { timeQuantitiesForFinance } from "../timesheets/public-api";
import {
  type PricedTask,
  compare,
  hourlyCharge,
  lastBilledMonth,
  minus,
  monthlyCharge,
  monthsBetween,
  rollupTaskPrices,
  toUsd,
  total,
} from "./calc";
import {
  INCOMPLETE_REASONS as R,
  type IncompleteReason,
  type SettlementStatus,
} from "./constants";
import {
  BILLABLE_MODELS,
  type FinanceProject,
  type FinanceSettings,
  MODULE,
  PROJECT_NOT_FOUND,
  type PricingRow,
  findProjectInScope,
  ledgerTotals,
  readPricing,
  readRatePeriods,
  readSettings,
  reopenState,
} from "./repository";
import { taskPrice } from "./schema";
import { financeTaskVisible } from "./scope-sql";
import { projectIdSchema } from "./validation";

export interface AmountDue {
  model: PricingRow["pricingModel"] | null;
  contractCurrency: string | null;
  billable: boolean;
  /** Fixed and task-based only. */
  contractValue: string | null;
  amountDue: string | null;
  complete: boolean;
  reasons: IncompleteReason[];
  /** Monthly: reopened after the billing months were last confirmed. */
  billingReview: boolean;
  /** Monthly: billed months counted. */
  billedMonths: number | null;
  /** Hourly: billable minutes counted (needs billing Read). */
  billableMinutes: number | null;
}

const currentMonth = () => `${companyToday().slice(0, 7)}-01`;

/** Every page of a project's time, inside `exec` (one snapshot). */
async function projectTime(
  exec: DbExecutor,
  actor: Actor,
  projectId: string,
  registry: Registry,
) {
  const rows: { workDate: string; billableMinutes: number | null }[] = [];
  let after: string | null = null;
  let complete = true;
  for (;;) {
    const page = await timeQuantitiesForFinance(
      actor,
      { projectId, after },
      registry,
      exec,
    );
    complete &&= page.complete;
    rows.push(...page.rows);
    if (!page.nextAfter) break;
    after = page.nextAfter;
  }
  return { rows, complete };
}

/** The viewer's tree of the project's tasks with their prices. */
async function pricedTasks(
  exec: DbExecutor,
  actor: Actor,
  projectId: string,
  registry: Registry,
): Promise<PricedTask[]> {
  const subject = scopeSubject(actor, registry);
  const rows = await exec
    .select({
      id: task.id,
      parentId: task.parentTaskId,
      statusCategory: task.statusCategory,
      price: taskPrice.amount,
      currency: taskPrice.currencyCode,
    })
    .from(task)
    .leftJoin(taskPrice, eq(taskPrice.taskId, task.id))
    .where(
      and(eq(task.projectId, projectId), financeTaskVisible(task.id, subject)),
    );
  return rows.map((r) => ({
    id: r.id,
    parentId: r.parentId,
    cancelled: r.statusCategory === "cancelled",
    price: r.price,
    currency: r.currency,
  }));
}

/**
 * The amount due of one project as `actor` may know it. Reads inside
 * `exec` (a report transaction, or a write transaction under the finance
 * lock). Never throws for missing permissions: restricted inputs make the
 * result incomplete with a reason.
 */
export async function amountDueOf(
  exec: DbExecutor,
  actor: Actor,
  project: FinanceProject,
  pricing: PricingRow | undefined,
  settings: FinanceSettings | null,
  registry: Registry,
): Promise<AmountDue> {
  const out: AmountDue = {
    model: null,
    contractCurrency: null,
    billable: true,
    contractValue: null,
    amountDue: null,
    complete: false,
    reasons: [],
    billingReview: false,
    billedMonths: null,
    billableMinutes: null,
  };
  if (!canField(actor, "projects", "pricing", "read", registry)) {
    out.reasons.push(R.pricingRestricted);
    return out;
  }
  if (!pricing) {
    out.reasons.push(R.priceNotSet);
    return out;
  }
  out.model = pricing.pricingModel;
  out.contractCurrency = pricing.currencyCode;
  if (!BILLABLE_MODELS.includes(pricing.pricingModel)) {
    out.billable = false;
    out.complete = true;
    return out;
  }
  const cur = pricing.currencyCode;
  switch (pricing.pricingModel) {
    case "fixed": {
      if (pricing.agreedAmount === null) {
        out.reasons.push(R.priceNotSet);
        return out;
      }
      out.contractValue = out.amountDue = pricing.agreedAmount;
      out.complete = true;
      return out;
    }
    case "hourly": {
      const periods = await readRatePeriods(exec, project.id, "hourly_rate");
      if (periods.some((p) => p.currencyCode !== cur)) {
        out.reasons.push(R.currencyMismatch);
        return out;
      }
      let time: Awaited<ReturnType<typeof projectTime>>;
      try {
        time = await projectTime(exec, actor, project.id, registry);
      } catch (e) {
        if (e instanceof AppError && e.code !== "VALIDATION") {
          out.reasons.push(R.timeRestricted);
          return out;
        }
        throw e;
      }
      if (!time.complete || time.rows.some((r) => r.billableMinutes === null)) {
        out.reasons.push(R.timeRestricted);
        return out;
      }
      const rows = time.rows.map((r) => ({
        workDate: r.workDate,
        billableMinutes: r.billableMinutes as number,
      }));
      const due = hourlyCharge(rows, pricing.hourlyRate, periods, cur);
      out.billableMinutes = rows.reduce((a, r) => a + r.billableMinutes, 0);
      if (due === null) {
        out.reasons.push(R.priceNotSet);
        return out;
      }
      out.amountDue = due;
      out.complete = true;
      return out;
    }
    case "monthly": {
      const periods = await readRatePeriods(exec, project.id, "monthly_amount");
      if (periods.some((p) => p.currencyCode !== cur)) {
        out.reasons.push(R.currencyMismatch);
        return out;
      }
      if (!settings?.billingStartMonth) {
        out.reasons.push(R.billingMonthsNotSet);
        return out;
      }
      const open =
        project.statusCategory === "open" ||
        project.statusCategory === "on_hold";
      const reopen = open
        ? await reopenState(exec, project.id, settings.billingConfirmedAt)
        : { lastClosedMonth: null, reopenedAfterConfirmation: false };
      const last = lastBilledMonth({
        explicitEnd: settings.billingEndMonth,
        closedMonth: project.closedOn
          ? `${project.closedOn.slice(0, 7)}-01`
          : null,
        lastClosedMonthBeforeReopen: reopen.lastClosedMonth,
        reopenedAfterConfirmation: reopen.reopenedAfterConfirmation,
        currentMonth: currentMonth(),
      });
      out.billingReview = last.review;
      const months =
        last.month < settings.billingStartMonth
          ? []
          : monthsBetween(settings.billingStartMonth, last.month);
      out.billedMonths = months.length;
      const due = monthlyCharge(months, pricing.agreedAmount, periods);
      if (due === null) {
        out.reasons.push(R.priceNotSet);
        return out;
      }
      out.amountDue = due;
      out.complete = true;
      return out;
    }
    case "task_based": {
      const tasksScope = scopeSubject(actor, registry).grantScope("tasks.view");
      const roll = rollupTaskPrices(
        tasksScope === null
          ? []
          : await pricedTasks(exec, actor, project.id, registry),
        cur,
      );
      out.reasons.push(...(roll.reasons as IncompleteReason[]));
      if (tasksScope !== "all") out.reasons.push(R.tasksRestricted);
      out.contractValue = out.amountDue = roll.total;
      out.complete = roll.complete && tasksScope === "all";
      return out;
    }
  }
  return out;
}

export interface Balance {
  settledTotal: string;
  refundedTotal: string;
  exemptedTotal: string;
  /** null unless the amount due is known and complete. */
  outstanding: string | null;
  credit: string | null;
  status: SettlementStatus;
  hasRefunds: boolean;
  grossUsd: string;
  refundsUsd: string;
  netUsd: string;
  marketplaceFeesUsd: string;
  processingFeesUsd: string;
  netAfterFeesUsd: string;
}

/** Ledger totals and the settlement status against `due`. */
export async function balanceOf(
  exec: DbExecutor,
  projectId: string,
  due: AmountDue,
  excludeId?: string,
): Promise<Balance> {
  const rows = await ledgerTotals(exec, projectId, excludeId);
  const of = (kind: string, k: "settled" | "usd" | "mfeeUsd" | "pfeeUsd") =>
    total(rows.filter((r) => r.kind === kind).map((r) => r[k]));
  const settled = of("payment", "settled");
  const refunded = of("refund", "settled");
  const exempted = of("exemption", "settled");
  const grossUsd = of("payment", "usd");
  const refundsUsd = of("refund", "usd");
  // Fees net of fees returned on refunds.
  const mfee = minus(of("payment", "mfeeUsd"), of("refund", "mfeeUsd"));
  const pfee = minus(of("payment", "pfeeUsd"), of("refund", "pfeeUsd"));
  const netUsd = minus(grossUsd, refundsUsd);
  const otherCurrency =
    due.contractCurrency !== null &&
    rows.some((r) => r.contractCurrency !== due.contractCurrency);
  let outstanding: string | null = null;
  let status: SettlementStatus;
  if (!due.billable) {
    status = "not_billable";
  } else if (!due.complete || due.amountDue === null || otherCurrency) {
    status = "not_set";
  } else {
    outstanding = minus(
      minus(total([due.amountDue, refunded]), settled),
      exempted,
    );
    const netSettled = minus(settled, refunded);
    const c = compare(outstanding, "0");
    if (c < 0) status = "overpaid";
    else if (c === 0)
      status =
        compare(exempted, "0") > 0 && compare(netSettled, due.amountDue) < 0
          ? "exempted"
          : "paid";
    else status = compare(netSettled, "0") > 0 ? "partially_paid" : "unpaid";
  }
  return {
    settledTotal: settled,
    refundedTotal: refunded,
    exemptedTotal: exempted,
    outstanding,
    credit:
      outstanding !== null && compare(outstanding, "0") < 0
        ? minus("0", outstanding)
        : null,
    status,
    hasRefunds: rows.some((r) => r.kind === "refund" && r.n > 0),
    grossUsd,
    refundsUsd,
    netUsd,
    marketplaceFeesUsd: mfee,
    processingFeesUsd: pfee,
    netAfterFeesUsd: minus(minus(netUsd, mfee), pfee),
  };
}

/**
 * Finance summary of one project for its Finance tab (FN4/FN5): pricing
 * terms as Finance applies them, amount due with completeness, ledger
 * totals, balance, settlement status and the current contract valuation.
 * One read-only REPEATABLE READ transaction: every figure (time pages
 * included) comes from the same snapshot. Values are masked by the
 * finance field groups; balances also need Projects pricing Read.
 */
export async function projectFinanceSummary(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "finance.view", registry);
  const { projectId } = parseInput(projectIdSchema, input);
  return db.transaction(
    async (tx) => {
      const p = await findProjectInScope(tx, actor, grant, projectId, registry);
      if (!p) throw notFound(PROJECT_NOT_FOUND);
      const pricing = await readPricing(tx, projectId);
      const settings = await readSettings(tx, projectId);
      const due = await amountDueOf(tx, actor, p, pricing, settings, registry);
      const balance = await balanceOf(tx, projectId, due);
      const rate =
        due.contractCurrency === "USD"
          ? "1"
          : (settings?.contractUsdRate ?? null);
      const reasons = [...due.reasons];
      if (due.billable && due.contractCurrency && rate === null) {
        reasons.push(R.contractRateMissing);
      }
      const valued = due.contractValue ?? due.amountDue;
      const result = {
        projectId,
        lifecycle: p.statusCategory,
        archived: p.archivedAt !== null || p.clientArchivedAt !== null,
        model: due.model,
        contractCurrency: due.contractCurrency,
        billable: due.billable,
        complete: due.complete,
        reasons,
        billingReview: due.billingReview,
        billedMonths: due.billedMonths,
        billingStartMonth: settings?.billingStartMonth ?? null,
        billingEndMonth: settings?.billingEndMonth ?? null,
        financeVersion: settings?.version ?? null,
        contractValue: due.complete ? due.contractValue : null,
        amountDue: due.complete ? due.amountDue : null,
        billableMinutes: due.billableMinutes,
        contractUsdRate: settings?.contractUsdRate ?? null,
        // Current valuation at the contract rate: never applied to cash.
        contractValueUsd:
          due.complete && valued !== null && rate !== null
            ? toUsd(valued, rate)
            : null,
        // Cash at each transaction's own rate vs the settled amounts at the
        // current contract rate: a comparison, not an accounting FX result.
        fxComparisonUsd:
          rate !== null && due.contractCurrency !== "USD"
            ? minus(
                balance.netUsd,
                toUsd(minus(balance.settledTotal, balance.refundedTotal), rate),
              )
            : null,
        settlementStatus: balance.status,
        hasRefunds: balance.hasRefunds,
        settledTotal: balance.settledTotal,
        refundedTotal: balance.refundedTotal,
        exemptedTotal: balance.exemptedTotal,
        outstanding: balance.outstanding,
        credit: balance.credit,
        grossUsd: balance.grossUsd,
        refundsUsd: balance.refundsUsd,
        netUsd: balance.netUsd,
        marketplaceFeesUsd: balance.marketplaceFeesUsd,
        processingFeesUsd: balance.processingFeesUsd,
        netAfterFeesUsd: balance.netAfterFeesUsd,
      };
      // Without revenue Read the status (derived from amounts) is withheld too.
      const revenue = canField(actor, MODULE, "revenue", "read", registry);
      return maskFields(
        actor,
        MODULE,
        revenue
          ? result
          : { ...result, settlementStatus: null, hasRefunds: null },
        registry,
      );
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** True when the actor holds finance.view for the project (for pages). */
export function canViewFinance(actor: Actor, registry: Registry = appRegistry) {
  return grantOf(actor, "finance.view", registry) !== null;
}
