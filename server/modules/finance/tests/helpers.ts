// Shared setup for the Finance tests (FN2–FN5). Synthetic data only: no
// real names, clients, amounts of real customers or real FX rates.
//
// Finance is disabled by default and the test reset truncates
// module_setting: call enableFinance() BEFORE loading any actor (actors
// carry their enabled modules).
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { db, pool } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { setProjectPricing } from "@/server/modules/projects/pricing-service";
import { createReferenceItem } from "@/server/modules/reference-data/service";
import { employeeWith, makeMarketplace } from "../../clients/tests/helpers";
import { makeProject } from "../../projects/tests/helpers";
import {
  type EntryOpts,
  TIME_BOSS,
  onTeam,
  recordTime,
} from "../../timesheets/tests/helpers";
import { recordPayment, recordRefund } from "../ledger-service";
import { setCurrencyActive } from "../pricing-service";
import { addSalaryPeriod } from "../salary-service";

export { employeeWith, makeMarketplace, makeProject, onTeam };

type Grants = ReadonlyArray<readonly [string, Scope | null]>;

export async function enableFinance(enabled = true) {
  await pool.query(
    `insert into module_setting (module_key, enabled) values ('finance', $1)
     on conflict (module_key) do update set enabled = excluded.enabled`,
    [enabled],
  );
}

/** Every Finance action; scoped ones at `scope`; no field groups. */
export function financeAt(scope: Scope): Grants {
  return [
    ["finance.view", scope],
    ["finance.record_payments", scope],
    ["finance.record_refunds", scope],
    ["finance.correct_transactions", scope],
    ["finance.manage_exemptions", scope],
    ["finance.manage_pricing", scope],
    ["finance.view_activity", scope],
    ["finance.manage_fees", null],
    ["finance.manage_currencies", null],
    ["finance.manage_salaries", null],
    ["finance.recalculate_costs", null],
    ["finance.view_reports", null],
  ];
}

export const FIN_ALL: Grants = financeAt("all");

export const fieldEdit = (...groups: string[]): Grants =>
  groups.map((g) => [`finance.fields.${g}.edit`, null] as const);
export const fieldRead = (...groups: string[]): Grants =>
  groups.map((g) => [`finance.fields.${g}.read`, null] as const);

export const FIN_FIELDS_EDIT: Grants = fieldEdit(
  "revenue",
  "fees",
  "costs",
  "salary",
  "references",
);

/** Projects, tasks, time and Finance at All, every field group, settings. */
export const FIN_BOSS: Grants = [
  ...TIME_BOSS,
  ...FIN_ALL,
  ...FIN_FIELDS_EDIT,
  ["settings.view", null],
  ["settings.manage", null],
  ["employees.view", "all"],
];

export interface FinanceWorld {
  boss: Awaited<ReturnType<typeof employeeWith>>;
  projectId: string;
  clientId: string;
}

/** Adds a salary period: 1,000 USD for 9,600 minutes unless given. */
export async function addSalary(
  actor: Actor,
  employeeUserId: string,
  o: Partial<{
    effectiveFrom: string;
    monthlySalary: string;
    salaryCurrency: string;
    monthlyMinutes: number;
    salaryUsdRate: string;
  }> = {},
) {
  return (
    await addSalaryPeriod(actor, {
      employeeUserId,
      effectiveFrom: "2026-01-01",
      monthlySalary: "1000",
      salaryCurrency: "USD",
      monthlyMinutes: 9600,
      salaryUsdRate: "1",
      ...o,
    })
  ).salaryPeriodId;
}

/** A team member of the project; their time is recorded by the boss. */
export async function worker(
  w: { boss: { actor: Actor }; projectId: string },
  name = "Synthetic Worker",
) {
  const e = await employeeWith([], name);
  await onTeam(w.projectId, e.user.id);
  return e.user.id;
}

/** Records time of `employeeUserId` as the boss; returns the entry id. */
export async function timeOf(
  w: { boss: { actor: Actor }; projectId: string },
  employeeUserId: string,
  o: Omit<EntryOpts, "employeeUserId"> = {},
): Promise<string> {
  const r = await recordTime(w.boss.actor, w.projectId, {
    workDate: "2026-03-02",
    ...o,
    employeeUserId,
  });
  return r.entryId!;
}

/** Snapshots of an entry, oldest first. */
export async function costRows(entryId: string) {
  const { rows } = await pool.query(
    `select entry_version, cost_rate_id, cost_usd::float8 as cost, duration_minutes,
            superseded_at is not null as superseded, recalculation_id
       from time_entry_cost where time_entry_id = $1 order by created_at, entry_version`,
    [entryId],
  );
  return rows;
}

/** Enables Finance; a boss; a project priced `model` in `currency`. */
export async function financeWorld(
  pricing: {
    pricingModel?: string;
    currencyCode?: string;
    agreedAmount?: string | null;
    hourlyRate?: string | null;
  } = {},
): Promise<FinanceWorld> {
  await enableFinance();
  const boss = await employeeWith(FIN_BOSS, "Finance Boss");
  const { projectId, clientId } = await makeProject(boss.actor);
  const model = pricing.pricingModel ?? "fixed";
  if (pricing.currencyCode && pricing.currencyCode !== "USD") {
    await activate(boss.actor, pricing.currencyCode);
  }
  await setProjectPricing(boss.actor, {
    projectId,
    expectedPricingVersion: null,
    pricingModel: model,
    currencyCode: pricing.currencyCode ?? "USD",
    agreedAmount:
      pricing.agreedAmount !== undefined
        ? pricing.agreedAmount
        : model === "fixed" || model === "monthly"
          ? "1000"
          : null,
    hourlyRate:
      pricing.hourlyRate !== undefined
        ? pricing.hourlyRate
        : model === "hourly"
          ? "50"
          : null,
  });
  return { boss, projectId, clientId };
}

export async function activate(actor: Actor, code: string) {
  const [r] = (
    await pool.query<{ version: number }>(
      "select version from finance_currency where code = $1",
      [code],
    )
  ).rows;
  await setCurrencyActive(actor, {
    code,
    active: true,
    expectedVersion: r?.version ?? null,
  });
}

export async function makePaymentMethod(
  actor: Actor,
  label = "Synthetic Transfer",
) {
  return (
    await createReferenceItem(actor, { category: "payment_method", label })
  ).id;
}

export interface PayOpts {
  amount?: string;
  currencyCode?: string;
  usdRate?: string;
  settledAmount?: string | null;
  occurredOn?: string;
  taskId?: string | null;
  marketplaceId?: string | null;
  paymentMethodId?: string | null;
  marketplaceFee?: string | null;
  processingFee?: string | null;
  transactionReference?: string | null;
  notes?: string | null;
  requestId?: string;
  confirmationToken?: string | null;
}

export function paymentInput(projectId: string, o: PayOpts = {}) {
  return {
    requestId: o.requestId ?? randomUUID(),
    projectId,
    occurredOn: o.occurredOn ?? "2026-01-15",
    taskId: o.taskId ?? null,
    currencyCode: o.currencyCode ?? "USD",
    amount: o.amount ?? "100",
    usdRate: o.usdRate ?? "1",
    settledAmount: o.settledAmount ?? null,
    marketplaceId: o.marketplaceId ?? null,
    paymentMethodId: o.paymentMethodId ?? null,
    marketplaceFee: o.marketplaceFee ?? null,
    processingFee: o.processingFee ?? null,
    transactionReference: o.transactionReference ?? null,
    notes: o.notes ?? null,
    confirmationToken: o.confirmationToken ?? null,
  };
}

/** Records a payment, confirming any warnings once. */
export async function pay(actor: Actor, projectId: string, o: PayOpts = {}) {
  const input = paymentInput(projectId, o);
  const first = await recordPayment(actor, input);
  if (!first.needsConfirmation) return first;
  return recordPayment(actor, {
    ...input,
    confirmationToken: first.confirmationToken,
  });
}

export function refundInput(
  paymentId: string,
  o: Partial<{
    amount: string;
    usdRate: string;
    settledAmount: string | null;
    occurredOn: string;
    marketplaceFeeReturned: string | null;
    processingFeeReturned: string | null;
    requestId: string;
  }> = {},
) {
  return {
    requestId: o.requestId ?? randomUUID(),
    paymentId,
    occurredOn: o.occurredOn ?? "2026-01-20",
    amount: o.amount ?? "10",
    usdRate: o.usdRate ?? "1",
    settledAmount: o.settledAmount ?? null,
    marketplaceFeeReturned: o.marketplaceFeeReturned ?? null,
    processingFeeReturned: o.processingFeeReturned ?? null,
    transactionReference: null,
    notes: null,
    confirmationToken: null,
  };
}

export async function refund(
  actor: Actor,
  paymentId: string,
  o: Parameters<typeof refundInput>[1] = {},
) {
  return recordRefund(actor, refundInput(paymentId, o));
}

export async function txRow(id: string) {
  const { rows } = await pool.query(
    "select * from finance_transaction where id = $1",
    [id],
  );
  return rows[0];
}

export async function financeAudit(entityType: string, entityId: string) {
  return db
    .select({
      action: auditLog.action,
      before: auditLog.before,
      after: auditLog.after,
    })
    .from(auditLog)
    .where(
      and(eq(auditLog.entityType, entityType), eq(auditLog.entityId, entityId)),
    )
    .orderBy(asc(auditLog.occurredAt));
}

/** Numeric strings compared by value ("100.0000" equals "100"). */
export const num = (v: string | null | undefined) =>
  v === null || v === undefined ? null : Number(v);
