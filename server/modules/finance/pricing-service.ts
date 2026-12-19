// Finance pricing (FN4): active currencies, project finance settings
// (billing months, contract USD rate), pricing changes of projects that
// have financial records, dated rate changes and task prices.
//
// project_pricing stays the single pricing record (Projects). Before a
// project has financial records it is edited in Projects as before; once it
// has any (a ledger record, a rate period or a task price), the database
// refuses every change that does not come through changeFinancePricing()
// here (migration 0014, project_pricing_finance_guard), and the contract
// currency can never change while active records use another currency.
import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { CURRENCY_CODES } from "@/lib/currency";
import { lockActor, type Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound, validation } from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  assertWritableFields,
  canField,
  maskFields,
} from "@/server/core/authz/fields";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import { writeAudit } from "@/server/core/audit/write";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { assertWritable as assertProjectWritable } from "../projects/project-service";
import { validatePricing } from "../projects/pricing-service";
import { project, projectPricing } from "../projects/schema";
import { task } from "../tasks/schema";
import { checkMoney, checkUsdRate } from "./calc";
import { clearContractRate } from "./contract-rate";
import { rethrowFinanceError } from "./errors";
import {
  MODULE,
  STALE_MESSAGE,
  TASK_NOT_FOUND,
  assertActiveCurrency,
  findProjectInScope,
  lockProjectForFinance,
  lockVisibleTask,
  readPricing,
  readRatePeriods,
} from "./repository";
import {
  financeCurrency,
  projectFinance,
  projectRatePeriod,
  taskPrice,
} from "./schema";
import { financeTaskVisible } from "./scope-sql";
import {
  currencyActiveSchema,
  financePricingSchema,
  projectFinanceSettingsSchema,
  projectIdSchema,
  ratePeriodSchema,
  taskIdSchema,
  taskPriceSchema,
  voidRatePeriodSchema,
} from "./validation";

/** Neutral: the actor may not have Projects pricing Read. */
export const PRICE_REFUSED_MESSAGE =
  "This kind of price does not apply to this project.";

function fieldError(path: string, message: string): never {
  throw validation(message, { issues: [{ path, message }] });
}

function writable(actor: Actor, props: readonly string[], registry: Registry) {
  assertWritableFields(
    actor,
    MODULE,
    Object.fromEntries(props.map((p) => [p, true])),
    registry,
  );
}

// ---------------------------------------------------------------- currencies

/** Every ISO currency with its Finance status (active for new records). */
export async function listCurrencies(
  actor: Actor,
  registry: Registry = appRegistry,
) {
  authorize(actor, "finance.view", registry);
  const rows = await db
    .select({
      code: financeCurrency.code,
      isActive: financeCurrency.isActive,
      version: financeCurrency.version,
    })
    .from(financeCurrency);
  const byCode = new Map(rows.map((r) => [r.code, r]));
  return CURRENCY_CODES.map((code) => ({
    code,
    isActive: byCode.get(code)?.isActive ?? false,
    version: byCode.get(code)?.version ?? null,
  }));
}

/** Activates or deactivates a currency for new records (USD stays active). */
export async function setCurrencyActive(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "finance.manage_currencies", registry);
  const data = parseInput(currencyActiveSchema, input);
  if (data.code === "USD" && !data.active) {
    fieldError("code", "USD is the reporting currency and stays active.");
  }
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "finance.manage_currencies", registry);
      const [cur] = await tx
        .select({
          isActive: financeCurrency.isActive,
          version: financeCurrency.version,
        })
        .from(financeCurrency)
        .where(eq(financeCurrency.code, data.code))
        .for("update");
      if ((cur?.version ?? null) !== data.expectedVersion) {
        throw conflict(STALE_MESSAGE);
      }
      let version = 1;
      if (!cur) {
        await tx.insert(financeCurrency).values({
          code: data.code,
          isActive: data.active,
          createdBy: me.userId,
          updatedBy: me.userId,
        });
      } else {
        version = cur.version + 1;
        await tx
          .update(financeCurrency)
          .set({
            isActive: data.active,
            version,
            updatedBy: me.userId,
            updatedAt: new Date(),
          })
          .where(eq(financeCurrency.code, data.code));
      }
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: data.active
          ? "finance.currency_activated"
          : "finance.currency_deactivated",
        entityType: "finance_currency",
        entityId: data.code,
        before: cur ? { isActive: cur.isActive } : null,
        after: { isActive: data.active },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

// ---------------------------------------------------------------- settings

/**
 * Billing months (monthly pricing) and the contract USD rate. Saving also
 * confirms the billing months (after a reopening, billing stays at the last
 * closing month until this is saved). The contract rate is a current
 * valuation, versioned and audited; it never changes recorded cash.
 */
export async function setProjectFinanceSettings(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "finance.manage_pricing", registry);
  writable(actor, ["contractUsdRate"], registry);
  const data = parseInput(projectFinanceSettingsSchema, input);
  if (data.billingEndMonth && !data.billingStartMonth) {
    fieldError("billingStartMonth", "Choose the first billing month.");
  }
  if (
    data.billingEndMonth &&
    data.billingStartMonth &&
    data.billingEndMonth < data.billingStartMonth
  ) {
    fieldError("billingEndMonth", "The last month cannot be before the first.");
  }
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const grant = authorize(me, "finance.manage_pricing", registry);
      writable(me, ["contractUsdRate"], registry);
      const { settings } = await lockProjectForFinance(
        tx,
        me,
        grant,
        data.projectId,
        registry,
      );
      // Version 1 = never saved (the row is created by the first finance
      // write of the project), so null and 1 both mean "never saved".
      if ((data.expectedVersion ?? 1) !== settings.version) {
        throw conflict(STALE_MESSAGE);
      }
      const pricing = await readPricing(tx, data.projectId, "share");
      let rate: string | null = null;
      if (data.contractUsdRate !== null) {
        if (!pricing) {
          fieldError("contractUsdRate", "Set the project's pricing first.");
        }
        // A rate typed for another currency (a form opened before the
        // contract currency changed) must not be saved for this one.
        if (data.contractCurrency !== pricing.currencyCode) {
          throw conflict(
            "The contract currency was changed. Reload and enter the rate for the new currency.",
          );
        }
        const c = checkUsdRate(data.contractUsdRate, pricing.currencyCode);
        if (!c.ok) fieldError("contractUsdRate", c.message);
        rate = c.value;
      }
      const version = settings.version + 1;
      await tx
        .update(projectFinance)
        .set({
          billingStartMonth: data.billingStartMonth,
          billingEndMonth: data.billingEndMonth,
          billingConfirmedAt: new Date(),
          contractUsdRate: rate,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(projectFinance.projectId, data.projectId));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "finance.settings_updated",
        entityType: "project_finance",
        entityId: data.projectId,
        before: {
          projectId: data.projectId,
          billingStartMonth: settings.billingStartMonth,
          billingEndMonth: settings.billingEndMonth,
          contractUsdRate: settings.contractUsdRate,
        },
        after: {
          projectId: data.projectId,
          billingStartMonth: data.billingStartMonth,
          billingEndMonth: data.billingEndMonth,
          contractUsdRate: rate,
        },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

// ---------------------------------------------------------------- pricing

/**
 * Changes the pricing of a project through Finance (the only way once it
 * has financial records). Needs finance.manage_pricing, projects.update,
 * Projects pricing Edit and Finance revenue Edit. Same model rules as
 * Projects (validatePricing). A new currency must be active; the database
 * refuses a currency change while active records use another currency. A
 * new currency clears the contract USD rate: it was the old currency's.
 * Rate changes from a date are rate periods, not edits of the base rate:
 * changing the base rate re-prices every date before the first period, so
 * it is audited as a pricing change of the project.
 */
export async function changeFinancePricing(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "finance.manage_pricing", registry);
  authorize(actor, "projects.update", registry);
  const props = ["pricingModel", "currencyCode", "agreedAmount", "hourlyRate"];
  assertProjectWritable(actor, props, registry);
  writable(actor, ["contractValue"], registry);
  const data = parseInput(financePricingSchema, input);
  const amounts = validatePricing(data);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const grant = authorize(me, "finance.manage_pricing", registry);
      authorize(me, "projects.update", registry);
      assertProjectWritable(me, props, registry);
      writable(me, ["contractValue"], registry);
      const { settings } = await lockProjectForFinance(
        tx,
        me,
        grant,
        data.projectId,
        registry,
      );
      const current = await readPricing(tx, data.projectId, "update");
      if ((current?.version ?? null) !== data.expectedPricingVersion) {
        throw conflict(
          "The pricing was changed by someone else. Reload and try again.",
        );
      }
      const newCurrency = current?.currencyCode !== data.currencyCode;
      if (newCurrency) {
        await assertActiveCurrency(tx, data.currencyCode, "currencyCode");
      }
      // Marks this transaction as a Finance pricing change (the 0014 guard
      // on project_pricing checks that project_finance was written here).
      await tx
        .update(projectFinance)
        .set({
          version: settings.version + 1,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(projectFinance.projectId, data.projectId));
      const next = {
        pricingModel: data.pricingModel,
        currencyCode: data.currencyCode,
        agreedAmount: amounts.agreedAmount,
        hourlyRate: amounts.hourlyRate,
      };
      let version = 1;
      if (!current) {
        await tx.insert(projectPricing).values({
          projectId: data.projectId,
          ...next,
          createdBy: me.userId,
          updatedBy: me.userId,
        });
      } else {
        version = current.version + 1;
        await tx
          .update(projectPricing)
          .set({
            ...next,
            version,
            updatedBy: me.userId,
            updatedAt: new Date(),
          })
          .where(eq(projectPricing.projectId, data.projectId));
      }
      if (newCurrency) await clearContractRate(tx, me, data.projectId);
      // Same event as a Projects pricing change (masked by projects.pricing).
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.pricing_updated",
        entityType: "project",
        entityId: data.projectId,
        before: current
          ? {
              pricingModel: current.pricingModel,
              currencyCode: current.currencyCode,
              agreedAmount: current.agreedAmount,
              hourlyRate: current.hourlyRate,
            }
          : null,
        after: { ...next, throughFinance: true },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

// ---------------------------------------------------------------- rate periods

/**
 * A new hourly rate or monthly amount from a date (in the contract
 * currency; the kind must match the current model). Earlier dates keep
 * their rate; nothing recorded is recalculated.
 */
export async function addRatePeriod(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ ratePeriodId: string }> {
  authorize(actor, "finance.manage_pricing", registry);
  writable(actor, ["rateAmount"], registry);
  const data = parseInput(ratePeriodSchema, input);
  if (
    data.rateKind === "monthly_amount" &&
    !data.effectiveFrom.endsWith("-01")
  ) {
    fieldError(
      "effectiveFrom",
      "A monthly amount changes from the first day of a month.",
    );
  }
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const grant = authorize(me, "finance.manage_pricing", registry);
      writable(me, ["rateAmount"], registry);
      await lockProjectForFinance(tx, me, grant, data.projectId, registry);
      const pricing = await readPricing(tx, data.projectId, "share");
      const expected = data.rateKind === "hourly_rate" ? "hourly" : "monthly";
      if (pricing?.pricingModel !== expected) {
        throw conflict(PRICE_REFUSED_MESSAGE);
      }
      const c = checkMoney(data.amount, pricing.currencyCode);
      if (!c.ok) fieldError("amount", c.message);
      const [row] = await tx
        .insert(projectRatePeriod)
        .values({
          projectId: data.projectId,
          rateKind: data.rateKind,
          effectiveFrom: data.effectiveFrom,
          amount: c.value,
          currencyCode: pricing.currencyCode,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: projectRatePeriod.id });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "finance.rate_added",
        entityType: "project_rate_period",
        entityId: row.id,
        after: {
          projectId: data.projectId,
          rateKind: data.rateKind,
          effectiveFrom: data.effectiveFrom,
          rateAmount: c.value,
          currencyCode: pricing.currencyCode,
        },
        context: auditContext(me),
      });
      return { ratePeriodId: row.id };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/** Voids a rate period (final, with a reason; the reason is not audited). */
export async function voidRatePeriod(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "finance.manage_pricing", registry);
  writable(actor, ["rateAmount"], registry);
  const data = parseInput(voidRatePeriodSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const grant = authorize(me, "finance.manage_pricing", registry);
      writable(me, ["rateAmount"], registry);
      const [first] = await tx
        .select({ projectId: projectRatePeriod.projectId })
        .from(projectRatePeriod)
        .where(eq(projectRatePeriod.id, data.ratePeriodId));
      if (!first) throw notFound("Rate not found.");
      await lockProjectForFinance(tx, me, grant, first.projectId, registry);
      const [r] = await tx
        .select()
        .from(projectRatePeriod)
        .where(eq(projectRatePeriod.id, data.ratePeriodId))
        .for("update");
      if (r.version !== data.expectedVersion) throw conflict(STALE_MESSAGE);
      if (r.voidedAt) throw conflict("This rate is already voided.");
      const version = r.version + 1;
      await tx
        .update(projectRatePeriod)
        .set({
          voidedAt: new Date(),
          voidedBy: me.userId,
          voidReason: data.reason,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(projectRatePeriod.id, r.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "finance.rate_voided",
        entityType: "project_rate_period",
        entityId: r.id,
        before: {
          projectId: r.projectId,
          rateKind: r.rateKind,
          effectiveFrom: r.effectiveFrom,
          rateAmount: r.amount,
        },
        after: { voided: true, reasonGiven: true },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/** Active rate periods of a project (finance.view; amounts need revenue Read). */
export async function listRatePeriods(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "finance.view", registry);
  const { projectId } = parseInput(projectIdSchema, input);
  if (!(await findProjectInScope(db, actor, grant, projectId, registry))) {
    throw notFound("Project not found.");
  }
  const rows = [
    ...(await readRatePeriods(db, [projectId], "hourly_rate")).map((r) => ({
      ...r,
      rateKind: "hourly_rate" as const,
    })),
    ...(await readRatePeriods(db, [projectId], "monthly_amount")).map((r) => ({
      ...r,
      rateKind: "monthly_amount" as const,
    })),
  ];
  return rows.map((r) =>
    maskFields(
      actor,
      MODULE,
      {
        id: r.id,
        rateKind: r.rateKind,
        effectiveFrom: r.effectiveFrom,
        rateAmount: r.amount,
        currencyCode: r.currencyCode,
        version: r.version,
      },
      registry,
    ),
  );
}

// ---------------------------------------------------------------- task prices

/** A visible task's own price, for the task page (revenue Read). */
export async function getTaskPrice(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  price: string | null;
  currencyCode: string | null;
  /** null = never saved. */
  version: number | null;
  /** null = not set, or no Projects pricing Read (with `taskBased`). */
  contractCurrency: string | null;
  taskBased: boolean | null;
}> {
  const grant = authorize(actor, "finance.view", registry);
  authorize(actor, "tasks.view", registry);
  assertQueryableFields(actor, MODULE, ["price"], registry);
  const { taskId } = parseInput(taskIdSchema, input);
  const [r] = await db
    .select({
      price: taskPrice.amount,
      currencyCode: taskPrice.currencyCode,
      version: taskPrice.version,
      contractCurrency: projectPricing.currencyCode,
      model: projectPricing.pricingModel,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .leftJoin(projectPricing, eq(projectPricing.projectId, project.id))
    .leftJoin(taskPrice, eq(taskPrice.taskId, task.id))
    .where(
      and(
        eq(task.id, taskId),
        scopeWhere(actor, grant, registry),
        financeTaskVisible(task.id, scopeSubject(actor, registry)),
      ),
    );
  if (!r) throw notFound(TASK_NOT_FOUND);
  const { contractCurrency, model, ...own } = r;
  return canField(actor, "projects", "pricing", "read", registry)
    ? { ...own, contractCurrency, taskBased: model === "task_based" }
    : { ...own, contractCurrency: null, taskBased: null };
}

/**
 * Sets (or clears, with null) a task's price in a task-based project.
 * "0" is an explicit zero. The price keeps the contract currency of the
 * moment. Needs finance.manage_pricing, revenue Edit and the task visible
 * (tasks.view; Tasks enabled).
 */
export async function setTaskPrice(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "finance.manage_pricing", registry);
  authorize(actor, "tasks.view", registry);
  writable(actor, ["price"], registry);
  const data = parseInput(taskPriceSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const grant = authorize(me, "finance.manage_pricing", registry);
      authorize(me, "tasks.view", registry);
      writable(me, ["price"], registry);
      const [t] = await tx
        .select({ projectId: task.projectId })
        .from(task)
        .where(eq(task.id, data.taskId));
      // A task of a project out of scope is refused like a missing one.
      if (
        !t ||
        !(await findProjectInScope(tx, me, grant, t.projectId, registry))
      ) {
        throw notFound("Task not found.");
      }
      await lockProjectForFinance(tx, me, grant, t.projectId, registry);
      await lockVisibleTask(tx, me, t.projectId, data.taskId, registry);
      const pricing = await readPricing(tx, t.projectId, "share");
      if (pricing?.pricingModel !== "task_based") {
        throw conflict(PRICE_REFUSED_MESSAGE);
      }
      let amount: string | null = null;
      if (data.amount !== null) {
        const c = checkMoney(data.amount, pricing.currencyCode, true);
        if (!c.ok) fieldError("amount", c.message);
        amount = c.value;
      }
      const [cur] = await tx
        .select()
        .from(taskPrice)
        .where(eq(taskPrice.taskId, data.taskId))
        .for("update");
      if ((cur?.version ?? null) !== data.expectedVersion)
        throw conflict(STALE_MESSAGE);
      let version = 1;
      if (!cur) {
        await tx.insert(taskPrice).values({
          taskId: data.taskId,
          projectId: t.projectId,
          amount,
          currencyCode: pricing.currencyCode,
          createdBy: me.userId,
          updatedBy: me.userId,
        });
      } else {
        version = cur.version + 1;
        await tx
          .update(taskPrice)
          .set({
            amount,
            currencyCode: pricing.currencyCode,
            version,
            updatedBy: me.userId,
            updatedAt: new Date(),
          })
          .where(eq(taskPrice.taskId, data.taskId));
      }
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "finance.task_price_set",
        entityType: "task_price",
        entityId: data.taskId,
        before: cur
          ? {
              projectId: t.projectId,
              taskId: data.taskId,
              price: cur.amount,
              currencyCode: cur.currencyCode,
            }
          : null,
        after: {
          projectId: t.projectId,
          taskId: data.taskId,
          price: amount,
          currencyCode: pricing.currencyCode,
        },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}
