// Fee rules (FN5): defaults for marketplace and payment processing fees,
// their resolution for a payment, and the fee preview of the payment form.
//
// Rules are immutable (deactivate + add a new one), so a payment's stored
// rule reference is its historical snapshot; recorded fees are stored
// amounts and are never recalculated from rules.
//
// Resolution for one fee kind (approved D10/D11 with corrections):
//   candidates: active, effective on or before the payment date, and every
//   dimension the rule names (marketplace / payment method / project / task)
//   equals the payment's; a marketplace rule needs a marketplace on the
//   payment, a processing rule a payment method;
//   precedence: task rule > project rule > marketplace/method rule > global;
//   at one level, a rule naming the marketplace/method beats one that does
//   not; then the latest effective_from. The unique index (nulls compared
//   as equal) makes ties impossible.
import "server-only";
import { type SQL, and, desc, eq, isNull, lte, or, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { lockActor, type Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound, validation } from "@/server/core/authz/errors";
import {
  assertWritableFields,
  canField,
  maskFields,
} from "@/server/core/authz/fields";
import { writeAudit } from "@/server/core/audit/write";
import { appRegistry, type Registry } from "@/server/core/registry";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { project } from "../projects/schema";
import { checkMoney, checkPercent, feeFromRule } from "./calc";
import { rethrowFinanceError } from "./errors";
import {
  MODULE,
  PROJECT_NOT_FOUND,
  STALE_MESSAGE,
  assertActiveCurrency,
  assertActiveItem,
  findProjectInScope,
  lockProjectForFinance,
  lockVisibleTask,
} from "./repository";
import { type FinanceFeeKind, financeFeeRule } from "./schema";
import { financeTaskVisible } from "./scope-sql";
import {
  deactivateFeeRuleSchema,
  feePreviewSchema,
  feeRuleSchema,
} from "./validation";

function fieldError(path: string, message: string): never {
  throw validation(message, { issues: [{ path, message }] });
}

function feesEdit(actor: Actor, registry: Registry) {
  assertWritableFields(actor, MODULE, { percent: true }, registry);
}

export type FeeRuleRow = typeof financeFeeRule.$inferSelect;

export interface FeeContext {
  projectId: string;
  taskId: string | null;
  occurredOn: string;
  marketplaceId: string | null;
  paymentMethodId: string | null;
}

/** The rule that applies to a payment for one fee kind, or null. */
export async function resolveFeeRule(
  exec: DbExecutor,
  kind: FinanceFeeKind,
  c: FeeContext,
): Promise<FeeRuleRow | null> {
  const dimension =
    kind === "marketplace"
      ? financeFeeRule.marketplaceId
      : financeFeeRule.paymentMethodId;
  const value = kind === "marketplace" ? c.marketplaceId : c.paymentMethodId;
  if (value === null) return null;
  const matches = (
    col: typeof financeFeeRule.projectId | typeof financeFeeRule.taskId,
    v: string | null,
  ): SQL => (v === null ? isNull(col) : or(isNull(col), eq(col, v))!);
  const [r] = await exec
    .select()
    .from(financeFeeRule)
    .where(
      and(
        eq(financeFeeRule.kind, kind),
        isNull(financeFeeRule.deactivatedAt),
        lte(financeFeeRule.effectiveFrom, c.occurredOn),
        or(isNull(dimension), eq(dimension, value)),
        matches(financeFeeRule.projectId, c.projectId),
        matches(financeFeeRule.taskId, c.taskId),
      ),
    )
    .orderBy(
      desc(sql`${financeFeeRule.taskId} is not null`),
      desc(sql`${financeFeeRule.projectId} is not null`),
      desc(sql`${dimension} is not null`),
      desc(financeFeeRule.effectiveFrom),
    )
    .limit(1);
  return r ?? null;
}

export interface ResolvedFees {
  marketplaceFeeRuleId: string | null;
  marketplaceFeeCalculated: string | null;
  processingFeeRuleId: string | null;
  processingFeeCalculated: string | null;
}

/**
 * Rule-calculated fees for a payment. The processing fee's basis uses the
 * ACTUAL marketplace fee (`actualMarketplaceFee` when the user corrected
 * it, else the calculated one). A fee the rules cannot give (no rule, or a
 * fixed part in another currency) is null: it must be entered manually. So
 * is a processing fee whose basis needs such a marketplace fee.
 */
export async function calculateFees(
  exec: DbExecutor,
  c: FeeContext,
  gross: string,
  currency: string,
  actualMarketplaceFee: string | null,
): Promise<ResolvedFees> {
  const m = await resolveFeeRule(exec, "marketplace", c);
  const mCalc = m ? feeFromRule(m, gross, "0", currency) : null;
  // null: a marketplace rule applies but cannot give the amount.
  const mFee = actualMarketplaceFee ?? (m ? mCalc : "0");
  const p = await resolveFeeRule(exec, "processing", c);
  const pCalc =
    p && (p.basis === "gross" || mFee !== null)
      ? feeFromRule(p, gross, mFee ?? "0", currency)
      : null;
  return {
    marketplaceFeeRuleId: m?.id ?? null,
    marketplaceFeeCalculated: mCalc,
    processingFeeRuleId: p?.id ?? null,
    processingFeeCalculated: pCalc,
  };
}

/** Fee preview for the payment form (fees Read; nothing is written). */
export async function previewFees(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "finance.record_payments", registry);
  if (!canField(actor, MODULE, "fees", "read", registry)) {
    return { marketplaceFeeCalculated: null, processingFeeCalculated: null };
  }
  const d = parseInput(feePreviewSchema, input);
  if (!(await findProjectInScope(db, actor, grant, d.projectId, registry))) {
    throw notFound(PROJECT_NOT_FOUND);
  }
  // A hidden task's rules must not show through the calculated fee.
  if (d.taskId)
    await lockVisibleTask(db, actor, d.projectId, d.taskId, registry);
  const gross = checkMoney(d.amount, d.currencyCode);
  if (!gross.ok) fieldError("amount", gross.message);
  let entered: string | null = null;
  if (d.marketplaceFee !== null) {
    const c = checkMoney(d.marketplaceFee, d.currencyCode, true);
    if (!c.ok) fieldError("marketplaceFee", c.message);
    entered = c.value;
  }
  const r = await calculateFees(
    db,
    {
      projectId: d.projectId,
      taskId: d.taskId,
      occurredOn: d.occurredOn,
      marketplaceId: d.marketplaceId,
      paymentMethodId: d.paymentMethodId,
    },
    gross.value,
    d.currencyCode,
    entered,
  );
  return maskFields(
    actor,
    MODULE,
    {
      marketplaceFeeRuleId: r.marketplaceFeeRuleId,
      marketplaceFeeCalculated: r.marketplaceFeeCalculated,
      processingFeeRuleId: r.processingFeeRuleId,
      processingFeeCalculated: r.processingFeeCalculated,
    },
    registry,
  );
}

/** Adds a fee rule (finance.manage_fees + fees Edit). */
export async function createFeeRule(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ feeRuleId: string }> {
  authorize(actor, "finance.manage_fees", registry);
  feesEdit(actor, registry);
  const d = parseInput(feeRuleSchema, input);
  if (d.kind === "marketplace" && d.paymentMethodId) {
    fieldError("paymentMethodId", "Marketplace fees are keyed by marketplace.");
  }
  if (d.kind === "processing" && d.marketplaceId) {
    fieldError("marketplaceId", "Processing fees are keyed by payment method.");
  }
  if (d.kind === "marketplace" && d.basis !== "gross") {
    fieldError("basis", "Marketplace fees are calculated on the gross amount.");
  }
  if (d.taskId && !d.projectId)
    fieldError("projectId", "Choose the task's project.");
  if (d.percent === null && d.fixedAmount === null) {
    fieldError("percent", "Enter a percentage, a fixed amount or both.");
  }
  let percent: string | null = null;
  if (d.percent !== null) {
    const c = checkPercent(d.percent);
    if (!c.ok) fieldError("percent", c.message);
    percent = c.value;
  }
  let fixed: string | null = null;
  if (d.fixedAmount !== null) {
    if (!d.fixedCurrency)
      fieldError("fixedCurrency", "Choose the fixed fee's currency.");
    const c = checkMoney(d.fixedAmount, d.fixedCurrency, true);
    if (!c.ok) fieldError("fixedAmount", c.message);
    fixed = c.value;
  }
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "finance.manage_fees", registry);
      feesEdit(me, registry);
      if (d.projectId) {
        // Project overrides: a project in the actor's finance.view scope.
        const view = authorize(me, "finance.view", registry);
        await lockProjectForFinance(tx, me, view, d.projectId, registry);
        if (d.taskId) {
          authorize(me, "tasks.view", registry);
          await lockVisibleTask(tx, me, d.projectId, d.taskId, registry);
        }
      }
      if (d.marketplaceId)
        await assertActiveItem(
          tx,
          d.marketplaceId,
          "marketplace",
          "marketplaceId",
        );
      if (d.paymentMethodId)
        await assertActiveItem(
          tx,
          d.paymentMethodId,
          "payment_method",
          "paymentMethodId",
        );
      if (d.fixedCurrency)
        await assertActiveCurrency(tx, d.fixedCurrency, "fixedCurrency");
      const values = {
        kind: d.kind,
        marketplaceId: d.marketplaceId,
        paymentMethodId: d.paymentMethodId,
        projectId: d.projectId,
        taskId: d.taskId,
        basis: d.basis,
        percent,
        fixedAmount: fixed,
        fixedCurrency: fixed === null ? null : d.fixedCurrency,
        effectiveFrom: d.effectiveFrom,
      };
      const [row] = await tx
        .insert(financeFeeRule)
        .values({ ...values, createdBy: me.userId, updatedBy: me.userId })
        .returning({ id: financeFeeRule.id });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "finance.fee_rule_created",
        entityType: "finance_fee_rule",
        entityId: row.id,
        after: values,
        context: auditContext(me),
      });
      return { feeRuleId: row.id };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/** Deactivates a fee rule (final). Recorded payments keep their fees. */
export async function deactivateFeeRule(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "finance.manage_fees", registry);
  feesEdit(actor, registry);
  const d = parseInput(deactivateFeeRuleSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "finance.manage_fees", registry);
      feesEdit(me, registry);
      const [first] = await tx
        .select({ projectId: financeFeeRule.projectId })
        .from(financeFeeRule)
        .where(eq(financeFeeRule.id, d.feeRuleId));
      if (!first) throw notFound("Fee rule not found.");
      if (first.projectId) {
        const view = authorize(me, "finance.view", registry);
        await lockProjectForFinance(tx, me, view, first.projectId, registry);
      }
      const [r] = await tx
        .select()
        .from(financeFeeRule)
        .where(eq(financeFeeRule.id, d.feeRuleId))
        .for("update");
      if (r.version !== d.expectedVersion) throw conflict(STALE_MESSAGE);
      if (r.deactivatedAt) throw conflict("This rule is already deactivated.");
      const version = r.version + 1;
      await tx
        .update(financeFeeRule)
        .set({
          deactivatedAt: new Date(),
          deactivatedBy: me.userId,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(financeFeeRule.id, r.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "finance.fee_rule_deactivated",
        entityType: "finance_fee_rule",
        entityId: r.id,
        before: { projectId: r.projectId, taskId: r.taskId, active: true },
        after: { projectId: r.projectId, taskId: r.taskId, active: false },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/**
 * Fee rules: global ones, and project/task overrides of projects in the
 * actor's finance.view scope. Values (percent, fixed) need fees Read.
 */
export async function listFeeRules(
  actor: Actor,
  input: { includeInactive?: boolean } = {},
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "finance.view", registry);
  const where = scopeWhere(actor, grant, registry);
  const subject = scopeSubject(actor, registry);
  const rows = await db
    .select({
      r: financeFeeRule,
      taskVisible: sql<boolean>`${financeTaskVisible(financeFeeRule.taskId, subject)}`,
    })
    .from(financeFeeRule)
    .leftJoin(project, eq(project.id, financeFeeRule.projectId))
    .where(
      and(
        input.includeInactive
          ? undefined
          : isNull(financeFeeRule.deactivatedAt),
        where ? or(isNull(financeFeeRule.projectId), where) : undefined,
      ),
    )
    .orderBy(financeFeeRule.kind, desc(financeFeeRule.effectiveFrom))
    .limit(500);
  return rows.map(({ r, taskVisible }) =>
    maskFields(
      actor,
      MODULE,
      {
        id: r.id,
        kind: r.kind,
        marketplaceId: r.marketplaceId,
        paymentMethodId: r.paymentMethodId,
        projectId: r.projectId,
        // A hidden task's id is never returned.
        taskId: taskVisible ? r.taskId : null,
        taskRestricted: r.taskId !== null && !taskVisible,
        basis: r.basis,
        percent: r.percent,
        fixedAmount: r.fixedAmount,
        fixedCurrency: r.fixedCurrency,
        effectiveFrom: r.effectiveFrom,
        active: r.deactivatedAt === null,
        version: r.version,
      },
      registry,
    ),
  );
}
