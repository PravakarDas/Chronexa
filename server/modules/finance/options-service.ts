// What the Finance pages need around the services: which sections and
// operations to offer, form context, searchable pickers and display names.
// Only records the actor can see are returned; nothing hidden is counted.
// Offering an operation is not permission: every service checks again.
import "server-only";
import {
  type SQL,
  and,
  asc,
  eq,
  ilike,
  inArray,
  isNull,
  or,
} from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { companyToday } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can, grantOf } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { assertQueryableFields, canField } from "@/server/core/authz/fields";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import { client } from "../clients/schema";
import { visibleClientCondition } from "../projects/repository";
import { project } from "../projects/schema";
import { allCountryOptions, referenceOptions } from "../reference-data/options";
import { referenceItem } from "../reference-data/schema";
import { task } from "../tasks/schema";
import type { PickerPage, PickerRef } from "../timesheets/options-service";
import { financeTimeAccess } from "../timesheets/public-api";
import {
  visibleClients,
  visibleProjects,
  visibleTasks,
} from "../timesheets/repository";
import {
  ARCHIVED_CLIENT_MESSAGE,
  ARCHIVED_PROJECT_MESSAGE,
  MODULE,
  PROJECT_NOT_FOUND,
  findProjectInScope,
  readPricing,
} from "./repository";
import { assertAllEmployees } from "./salary-service";
import { financeCurrency } from "./schema";
import { financeTaskVisible } from "./scope-sql";
import {
  pickerSchema,
  projectIdSchema,
  projectPickerSchema,
  taskPickerSchema,
} from "./validation";

const PAGE_SIZE = 20;

// ---------------------------------------------------------------- access

/** The parts of the Finance area the actor can open (needs finance.view). */
export function financeSections(
  actor: Actor,
  registry: Registry = appRegistry,
) {
  const has = (key: string) => can(actor, key, registry);
  const read = (group: string) =>
    canField(actor, MODULE, group, "read", registry);
  const view = has("finance.view");
  const allEmployees =
    grantOf(actor, "employees.view", registry)?.scope === "all";
  const time = financeTimeAccess(actor, registry);
  return {
    payments: view,
    reports: has("finance.view_reports"),
    fees: view && read("fees"),
    currencies: has("finance.manage_currencies"),
    salaries: view && read("salary") && allEmployees,
    costs:
      has("finance.recalculate_costs") &&
      canField(actor, MODULE, "costs", "edit", registry) &&
      time,
    /** Reports only: costs per employee. */
    employeeCosts:
      has("finance.view_reports") &&
      read("salary") &&
      read("costs") &&
      allEmployees &&
      time,
    /** Reports only: contract values, balances, outstanding, overpaid. */
    balances:
      has("finance.view_reports") &&
      read("revenue") &&
      canField(actor, "projects", "pricing", "read", registry),
  };
}
export type FinanceSections = ReturnType<typeof financeSections>;

/** Finance operations to offer for one project in the actor's scope. */
export async function projectFinanceAccess(
  actor: Actor,
  projectId: string,
  registry: Registry = appRegistry,
) {
  const view = authorize(actor, "finance.view", registry);
  const p = await findProjectInScope(db, actor, view, projectId, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  const readOnlyReason = p.clientArchivedAt
    ? ARCHIVED_CLIENT_MESSAGE
    : p.archivedAt
      ? ARCHIVED_PROJECT_MESSAGE
      : null;
  /** The action is granted at a scope that covers this writable project. */
  const may = async (key: string) => {
    const g = readOnlyReason ? null : grantOf(actor, key, registry);
    return (
      !!g && !!(await findProjectInScope(db, actor, g, projectId, registry))
    );
  };
  const edit = (...groups: string[]) =>
    groups.every((g) => canField(actor, MODULE, g, "edit", registry));
  const money = edit("revenue");
  const moneyAndFees = edit("revenue", "fees");
  const payment = moneyAndFees && (await may("finance.record_payments"));
  const refund = moneyAndFees && (await may("finance.record_refunds"));
  const exemption = money && (await may("finance.manage_exemptions"));
  const correct = money && (await may("finance.correct_transactions"));
  const pricing = money && (await may("finance.manage_pricing"));
  return {
    readOnlyReason,
    recordPayments: payment,
    recordRefunds: refund,
    manageExemptions: exemption,
    voidRecords: correct,
    /** Void + replacement also needs the kind's own permission. */
    correct: {
      payment: correct && payment,
      refund: correct && refund,
      exemption: correct && exemption,
    },
    managePricing: pricing,
    changeContract:
      pricing &&
      canField(actor, "projects", "pricing", "edit", registry) &&
      can(actor, "projects.update", registry),
    syncCosts: !readOnlyReason && financeSections(actor, registry).costs,
  };
}
export type ProjectFinanceAccess = Awaited<
  ReturnType<typeof projectFinanceAccess>
>;

// ---------------------------------------------------------------- form context

/** Choices for recording a payment of one project. */
export async function paymentFormContext(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "finance.record_payments", registry);
  const { projectId } = parseInput(projectIdSchema, input);
  if (!(await findProjectInScope(db, actor, grant, projectId, registry))) {
    throw notFound(PROJECT_NOT_FOUND);
  }
  const pricingRead =
    canField(actor, MODULE, "revenue", "read", registry) &&
    canField(actor, "projects", "pricing", "read", registry);
  return {
    today: companyToday(),
    /** null: not set, or the actor may not read the pricing. */
    contractCurrency: pricingRead
      ? ((await readPricing(db, projectId))?.currencyCode ?? null)
      : null,
    currencies: await activeCurrencies(),
    marketplaces: await referenceOptions(db, "marketplace"),
    paymentMethods: await referenceOptions(db, "payment_method"),
    tasksAvailable: can(actor, "tasks.view", registry),
  };
}
export type PaymentFormContext = Awaited<ReturnType<typeof paymentFormContext>>;

/**
 * Reference choices of the Finance pages: active ones for forms, every one
 * for filters. Countries only with clients.view.
 */
export async function financeChoices(
  actor: Actor,
  includeInactive: boolean,
  registry: Registry = appRegistry,
) {
  authorize(actor, "finance.view", registry);
  const opts = { includeInactive };
  const [marketplaces, paymentMethods, countries] = await Promise.all([
    referenceOptions(db, "marketplace", opts),
    referenceOptions(db, "payment_method", opts),
    can(actor, "clients.view", registry) ? allCountryOptions(db) : [],
  ]);
  return { marketplaces, paymentMethods, countries };
}

/** Codes of the currencies new financial records may use. */
export async function activeCurrencies(): Promise<string[]> {
  const rows = await db
    .select({ code: financeCurrency.code })
    .from(financeCurrency)
    .where(eq(financeCurrency.isActive, true))
    .orderBy(asc(financeCurrency.code));
  return rows.map((r) => r.code);
}

// ---------------------------------------------------------------- pickers

/** Names or codes containing `q`, taken literally. */
function matches(
  q: string,
  ...columns: Parameters<typeof ilike>[0][]
): SQL | undefined {
  if (!q) return undefined;
  const term = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  return or(...columns.map((c) => ilike(c, term)));
}

function paged<T>(rows: T[], page: number): PickerPage<T> {
  return {
    rows: rows.slice(0, PAGE_SIZE),
    page,
    hasMore: rows.length > PAGE_SIZE,
  };
}

/** Projects in the finance.view scope. */
export async function searchFinanceProjects(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  const grant = authorize(actor, "finance.view", registry);
  const f = parseInput(projectPickerSchema, input ?? {});
  const rows = await db
    .select({ id: project.id, code: project.code, name: project.name })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(
      and(
        scopeWhere(actor, grant, registry),
        f.purpose === "entry"
          ? and(isNull(project.archivedAt), isNull(client.archivedAt))
          : undefined,
        matches(f.q, project.name, project.code),
      ),
    )
    .orderBy(asc(project.name), asc(project.id))
    .limit(PAGE_SIZE + 1)
    .offset((f.page - 1) * PAGE_SIZE);
  return paged(rows, f.page);
}

/** Visible tasks of one project (none without task access). */
export async function searchFinanceTasks(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  const grant = authorize(actor, "finance.view", registry);
  const f = parseInput(taskPickerSchema, input);
  const rows = await db
    .select({ id: task.id, code: task.code, name: task.name })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(
      and(
        eq(project.id, f.projectId),
        scopeWhere(actor, grant, registry),
        financeTaskVisible(task.id, scopeSubject(actor, registry)),
        matches(f.q, task.name, task.code),
      ),
    )
    .orderBy(asc(task.name), asc(task.id))
    .limit(PAGE_SIZE + 1)
    .offset((f.page - 1) * PAGE_SIZE);
  return paged(rows, f.page);
}

/** Visible clients (clients.view), for report filters. */
export async function searchFinanceClients(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  authorize(actor, "finance.view", registry);
  authorize(actor, "clients.view", registry);
  const f = parseInput(pickerSchema, input ?? {});
  const rows = await db
    .select({ id: client.id, code: client.code, name: client.name })
    .from(client)
    .where(
      and(
        visibleClientCondition(actor, registry),
        matches(f.q, client.name, client.code),
      ),
    )
    .orderBy(asc(client.name), asc(client.id))
    .limit(PAGE_SIZE + 1)
    .offset((f.page - 1) * PAGE_SIZE);
  return paged(rows, f.page);
}

/** Employees, inactive included (their past work has a cost): salary Read. */
export async function searchFinanceEmployees(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<{ userId: string; name: string; active: boolean }>> {
  assertSalaryRead(actor, registry);
  const f = parseInput(pickerSchema, input ?? {});
  const rows = await db
    .select({ userId: user.id, name: user.name, status: employee.status })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .where(matches(f.q, user.name))
    .orderBy(asc(user.name), asc(user.id))
    .limit(PAGE_SIZE + 1)
    .offset((f.page - 1) * PAGE_SIZE);
  return paged(
    rows.map((r) => ({
      userId: r.userId,
      name: r.name,
      active: r.status === "active",
    })),
    f.page,
  );
}

function assertSalaryRead(actor: Actor, registry: Registry) {
  authorize(actor, "finance.view", registry);
  assertQueryableFields(actor, MODULE, ["employeeUserId"], registry);
  assertAllEmployees(actor, registry);
}

/** An employee chosen on the salary page, or null. */
export async function financeEmployee(
  actor: Actor,
  userId: string,
  registry: Registry = appRegistry,
): Promise<{ name: string; active: boolean } | null> {
  assertSalaryRead(actor, registry);
  const [r] = await db
    .select({ name: user.name, status: employee.status })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .where(eq(employee.userId, userId));
  return r ? { name: r.name, active: r.status === "active" } : null;
}

// ---------------------------------------------------------------- names

type Ids = readonly (string | null | undefined)[];
const given = (ids: Ids = []) => ids.filter((x): x is string => !!x);

/**
 * Names for ids in rows and URL filters. An id of a record the actor cannot
 * see has no name here, so a typed-in id reveals nothing. Marketplaces and
 * payment methods (`items`) are not sensitive; archived ones keep theirs.
 */
export async function financeLabels(
  actor: Actor,
  ids: { projects?: Ids; tasks?: Ids; clients?: Ids; items?: Ids },
  registry: Registry = appRegistry,
) {
  authorize(actor, "finance.view", registry);
  const named = (m: Map<string, { code: string; name: string }>) =>
    Object.fromEntries(
      [...m].map(([id, r]) => [id, `${r.code} · ${r.name}`]),
    ) as Record<string, string | undefined>;
  const itemIds = given(ids.items);
  const [projects, tasks, clients, items] = await Promise.all([
    visibleProjects(db, actor, given(ids.projects), registry),
    visibleTasks(db, actor, given(ids.tasks), registry),
    visibleClients(db, actor, given(ids.clients), registry),
    itemIds.length === 0
      ? []
      : db
          .select({ id: referenceItem.id, label: referenceItem.label })
          .from(referenceItem)
          .where(inArray(referenceItem.id, itemIds)),
  ]);
  return {
    projects: named(projects),
    tasks: named(tasks),
    clients: named(clients),
    items: Object.fromEntries(items.map((i) => [i.id, i.label])) as Record<
      string,
      string | undefined
    >,
  };
}
export type FinanceLabels = Awaited<ReturnType<typeof financeLabels>>;
