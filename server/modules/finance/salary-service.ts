// Employee salary periods (FN6): the basis of developer costs. A period
// starts on a date and applies until the employee's next active period, so
// periods never overlap (one active period per employee and start date,
// unique index). Rows are immutable: a correction voids the period and adds
// the corrected one in the same transaction. Recorded cost snapshots never
// change here (cost-service.ts, explicit recalculation only).
//
// Access: salaries are personal data. Every function needs the Salary field
// group and employees.view at All (there is no own-salary view, D22);
// writes also need finance.manage_salaries. No refusal contains a value.
//
// Lock order: lockActor → the employee's row FOR NO KEY UPDATE (cost writes
// take it FOR SHARE, so they see a salary change whole or not at all) → the
// period FOR UPDATE.
import "server-only";
import { and, desc, eq, isNull } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import {
  conflict,
  forbidden,
  notFound,
  validation,
} from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  assertWritableFields,
  maskFields,
} from "@/server/core/authz/fields";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import {
  checkMoney,
  checkUsdRate,
  compare,
  hourlyCostUsd,
  toUsd,
} from "./calc";
import { rethrowFinanceError } from "./errors";
import { MODULE, STALE_MESSAGE, assertActiveCurrency } from "./repository";
import { employeeCostRate } from "./schema";
import {
  type SalaryPeriodInput,
  correctSalaryPeriodSchema,
  listSalaryPeriodsSchema,
  salaryPeriodSchema,
  voidSalaryPeriodSchema,
} from "./validation";

const EMPLOYEE_NOT_FOUND = "Employee not found.";
const PERIOD_NOT_FOUND = "Salary period not found.";
/** Keeps every cost far below numeric(28,10), even at 1 minute a month. */
const MAX_MONTHLY_USD = "1000000000000";

function fieldError(path: string, message: string): never {
  throw validation(message, { issues: [{ path, message }] });
}

/** Salary data names an employee: needs the whole directory. */
export function assertAllEmployees(actor: Actor, registry: Registry) {
  if (authorize(actor, "employees.view", registry).scope !== "all") {
    throw forbidden("Salary information needs Employees View at All.");
  }
}

function assertCanManage(actor: Actor, registry: Registry) {
  authorize(actor, "finance.manage_salaries", registry);
  assertWritableFields(actor, MODULE, { monthlySalary: true }, registry);
  assertAllEmployees(actor, registry);
}

/** Active or inactive: past work of a former employee still has a cost. */
async function lockEmployee(tx: DbExecutor, userId: string) {
  const [e] = await tx
    .select({ userId: employee.userId })
    .from(employee)
    .where(eq(employee.userId, userId))
    .for("no key update");
  if (!e) throw notFound(EMPLOYEE_NOT_FOUND);
}

function auditValues(d: SalaryPeriodInput) {
  return {
    employeeUserId: d.employeeUserId,
    salaryEffectiveFrom: d.effectiveFrom,
    monthlySalary: d.monthlySalary,
    salaryCurrency: d.salaryCurrency,
    monthlyMinutes: d.monthlyMinutes,
    salaryUsdRate: d.salaryUsdRate,
  };
}

async function insertPeriod(
  tx: DbExecutor,
  me: Actor,
  d: SalaryPeriodInput,
  replacesId: string | null,
): Promise<string> {
  await assertActiveCurrency(tx, d.salaryCurrency, "salaryCurrency");
  const salary = checkMoney(d.monthlySalary, d.salaryCurrency, true);
  if (!salary.ok) fieldError("monthlySalary", salary.message);
  const rate = checkUsdRate(d.salaryUsdRate, d.salaryCurrency);
  if (!rate.ok) fieldError("salaryUsdRate", rate.message);
  if (compare(toUsd(salary.value, rate.value), MAX_MONTHLY_USD) >= 0) {
    fieldError("monthlySalary", "The amount is too large.");
  }
  const [row] = await tx
    .insert(employeeCostRate)
    .values({
      userId: d.employeeUserId,
      effectiveFrom: d.effectiveFrom,
      monthlySalary: salary.value,
      salaryCurrency: d.salaryCurrency,
      monthlyMinutes: d.monthlyMinutes,
      usdRate: rate.value,
      createdBy: me.userId,
      updatedBy: me.userId,
    })
    .returning({ id: employeeCostRate.id });
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: "finance.salary_added",
    entityType: "employee_cost_rate",
    entityId: row.id,
    after: {
      ...auditValues({
        ...d,
        monthlySalary: salary.value,
        salaryUsdRate: rate.value,
      }),
      replacesId,
    },
    context: auditContext(me),
  });
  return row.id;
}

/** Locks the employee, then their active period at the expected version. */
async function lockPeriod(tx: DbExecutor, id: string, expectedVersion: number) {
  const [first] = await tx
    .select({ userId: employeeCostRate.userId })
    .from(employeeCostRate)
    .where(eq(employeeCostRate.id, id));
  if (!first) throw notFound(PERIOD_NOT_FOUND);
  await lockEmployee(tx, first.userId);
  const [r] = await tx
    .select()
    .from(employeeCostRate)
    .where(eq(employeeCostRate.id, id))
    .for("update");
  if (r.version !== expectedVersion) throw conflict(STALE_MESSAGE);
  if (r.voidedAt) throw conflict("This salary period is already voided.");
  return r;
}

async function voidPeriod(
  tx: DbExecutor,
  me: Actor,
  r: typeof employeeCostRate.$inferSelect,
  reason: string,
) {
  await tx
    .update(employeeCostRate)
    .set({
      voidedAt: new Date(),
      voidedBy: me.userId,
      voidReason: reason,
      version: r.version + 1,
      updatedBy: me.userId,
      updatedAt: new Date(),
    })
    .where(eq(employeeCostRate.id, r.id));
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: "finance.salary_voided",
    entityType: "employee_cost_rate",
    entityId: r.id,
    before: auditValues({
      employeeUserId: r.userId,
      effectiveFrom: r.effectiveFrom,
      monthlySalary: r.monthlySalary,
      salaryCurrency: r.salaryCurrency,
      monthlyMinutes: r.monthlyMinutes,
      salaryUsdRate: r.usdRate,
    }),
    after: { voided: true, reasonGiven: true },
    context: auditContext(me),
  });
}

/** Adds a salary period from a date (past and future dates allowed). */
export async function addSalaryPeriod(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ salaryPeriodId: string }> {
  assertCanManage(actor, registry);
  const data = parseInput(salaryPeriodSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      assertCanManage(me, registry);
      await lockEmployee(tx, data.employeeUserId);
      return { salaryPeriodId: await insertPeriod(tx, me, data, null) };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/**
 * Corrects a period: voids it (with a reason) and adds the corrected period
 * of the same employee, in one transaction. The void comes first because
 * only one active period may start on a date; 0014 only accepts a link to a
 * row that already exists, so the link is the audit entry's `replacesId`.
 */
export async function correctSalaryPeriod(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ salaryPeriodId: string }> {
  assertCanManage(actor, registry);
  const data = parseInput(correctSalaryPeriodSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      assertCanManage(me, registry);
      const r = await lockPeriod(tx, data.salaryPeriodId, data.expectedVersion);
      await voidPeriod(tx, me, r, data.reason);
      return {
        salaryPeriodId: await insertPeriod(
          tx,
          me,
          { ...data, employeeUserId: r.userId },
          r.id,
        ),
      };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/** Voids a period (final): the employee's earlier period applies again. */
export async function voidSalaryPeriod(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  assertCanManage(actor, registry);
  const data = parseInput(voidSalaryPeriodSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      assertCanManage(me, registry);
      const r = await lockPeriod(tx, data.salaryPeriodId, data.expectedVersion);
      await voidPeriod(tx, me, r, data.reason);
      return { version: r.version + 1 };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/** An employee's salary history, newest first (salary Read). */
export async function listSalaryPeriods(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  authorize(actor, "finance.view", registry);
  assertQueryableFields(actor, MODULE, ["monthlySalary"], registry);
  assertAllEmployees(actor, registry);
  const f = parseInput(listSalaryPeriodsSchema, input);
  const [e] = await db
    .select({ userId: employee.userId })
    .from(employee)
    .where(eq(employee.userId, f.employeeUserId));
  if (!e) throw notFound(EMPLOYEE_NOT_FOUND);
  const rows = await db
    .select()
    .from(employeeCostRate)
    .where(
      and(
        eq(employeeCostRate.userId, f.employeeUserId),
        f.includeVoided ? undefined : isNull(employeeCostRate.voidedAt),
      ),
    )
    .orderBy(
      desc(employeeCostRate.effectiveFrom),
      desc(employeeCostRate.createdAt),
    );
  return rows.map((r) =>
    maskFields(
      actor,
      MODULE,
      {
        id: r.id,
        employeeUserId: r.userId,
        salaryEffectiveFrom: r.effectiveFrom,
        monthlySalary: r.monthlySalary,
        salaryCurrency: r.salaryCurrency,
        monthlyMinutes: r.monthlyMinutes,
        salaryUsdRate: r.usdRate,
        hourlyCostUsd: hourlyCostUsd(
          r.monthlySalary,
          r.usdRate,
          r.monthlyMinutes,
        ),
        voided: r.voidedAt !== null,
        voidReason: r.voidReason,
        version: r.version,
      },
      registry,
    ),
  );
}
