// Finance reports (FN7, decisions D21–D24): cash and costs over a period by
// month, year, project, client, country, marketplace or payment method;
// project figures with profit; task figures; costs per employee; contract
// values of completed projects. Read-only, one REPEATABLE READ snapshot per
// report, totals summed by the database.
//
// Formulas (USD):
//   net           gross payments − refunds
//   fees          fees of payments − fees returned on refunds
//   cash profit   net − marketplace fees − processing fees − developer costs
//   cash margin   cash profit ÷ net
//   contract minus costs (not final)   contract value or charges at the
//                 contract rate − developer costs; margin on that value
// Payments, refunds and fees count on their own date, costs on the work
// date; a period's profit is an estimate, not recognised revenue. Agreed
// values, charges and received cash are never mixed. Costs are never
// allocated to marketplaces or payment methods.
//
// Access: finance.view_reports, projects in the finance.view scope (inside
// projects.view), field groups. Costs also need Timesheets time access; a
// profit needs revenue, fees and costs all readable and complete, otherwise
// it is null with reasons. Client and country figures also need clients.view
// and cover only clients in that scope. Report totals are given only when
// nothing is hidden (`companyWide`). Rows are ordered by name, code or
// period, never by an amount.
import "server-only";
import {
  type SQL,
  and,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { user } from "@/db/schema";
import { daysBetween } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { forbidden, notFound, validation } from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  canField,
  maskFields,
} from "@/server/core/authz/fields";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { client } from "../clients/schema";
import { project } from "../projects/schema";
import { referenceItem } from "../reference-data/schema";
import { financeTimeAccess } from "../timesheets/public-api";
import { timeEntry } from "../timesheets/schema";
import {
  type CostFigure,
  type CostSum,
  compare,
  costFigure,
  marginPercent,
  minus,
  rollupTaskCosts,
  rollupTaskPrices,
  total,
} from "./calc";
import {
  INCOMPLETE_REASONS as R,
  type IncompleteReason,
  PROJECT_REPORT_PAGE_SIZE,
  REPORT_MAX_DAYS,
  REPORT_PAGE_SIZE,
  YEARLY_REPORT_MAX_DAYS,
} from "./constants";
import { costSums } from "./cost-service";
import {
  MODULE,
  PROJECT_NOT_FOUND,
  findProjectInScope,
  readPricing,
  readProjectTerms,
} from "./repository";
import { assertAllEmployees } from "./salary-service";
import { financeTransaction } from "./schema";
import {
  type ReportGroup,
  cashReportSchema,
  contractReportSchema,
  employeeCostReportSchema,
  projectIdSchema,
  projectReportSchema,
} from "./validation";
import {
  type ProjectFigures,
  WITHOUT_REVENUE,
  pricedTasks,
  projectFigures,
} from "./valuation-service";

const SNAPSHOT = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

/** Projects evaluated together when a report must look at many. */
const SCAN_SIZE = 100;
/** Most scans of one filtered page (then `nextAfter` continues). */
const MAX_SCANS = 10;
/** Most projects of the contract report. */
const MAX_CONTRACTS = 2000;

// ---------------------------------------------------------------- access

interface ReportScope {
  /** On the unaliased `project` (and `client`) tables. */
  where: SQL | undefined;
  /** Nothing is hidden from the viewer by a record scope. */
  companyWide: boolean;
}

function reportScope(
  actor: Actor,
  registry: Registry,
  byClient: boolean,
): ReportScope {
  authorize(actor, "finance.view_reports", registry);
  const grant = authorize(actor, "finance.view", registry);
  const projects = scopeSubject(actor, registry).grantScope("projects.view");
  const base = {
    where: scopeWhere(actor, grant, registry),
    companyWide: grant.scope === "all" && projects === "all",
  };
  if (!byClient) return base;
  const clients = authorize(actor, "clients.view", registry);
  return {
    where: and(base.where, scopeWhere(actor, clients, registry)),
    companyWide: base.companyWide && clients.scope === "all",
  };
}

interface Reads {
  revenue: boolean;
  fees: boolean;
  /** Why costs cannot be shown at all, or null. */
  costsBlocked: IncompleteReason | null;
}

function readsOf(actor: Actor, registry: Registry): Reads {
  const read = (g: string) => canField(actor, MODULE, g, "read", registry);
  const costs = read("costs");
  return {
    revenue: read("revenue"),
    fees: read("fees"),
    costsBlocked: !costs
      ? R.costsRestricted
      : financeTimeAccess(actor, registry)
        ? null
        : R.timeRestricted,
  };
}

function assertPeriod(from: string, to: string, max: number) {
  if (daysBetween(from, to) >= max) {
    const message = `Choose a range of at most ${max} days.`;
    throw validation(message, { issues: [{ path: "to", message }] });
  }
}

function projectConditions(f: {
  projectId: string | null;
  clientId?: string | null;
  countryCode?: string | null;
  statusCategory?: "open" | "on_hold" | "completed" | "cancelled" | null;
}) {
  return and(
    f.projectId ? eq(project.id, f.projectId) : undefined,
    f.clientId ? eq(project.clientId, f.clientId) : undefined,
    f.countryCode ? eq(client.countryCode, f.countryCode) : undefined,
    f.statusCategory ? eq(project.statusCategory, f.statusCategory) : undefined,
  );
}

// ---------------------------------------------------------------- figures

interface Cash {
  grossUsd: string;
  refundsUsd: string;
  netUsd: string;
  marketplaceFeesUsd: string;
  processingFeesUsd: string;
  netAfterFeesUsd: string;
}

/** Active payments and refunds per `key`, at their own USD values. */
async function cashSums(
  exec: DbExecutor,
  key: SQL,
  where: SQL | undefined,
): Promise<Map<string | null, Cash>> {
  const t = financeTransaction;
  const of = (column: typeof t.amountUsd, kind: "payment" | "refund") =>
    sql<string>`coalesce(sum(${column}) filter (where ${t.kind} = ${kind}), 0)::text`;
  const rows = await exec
    .select({
      key: sql<string | null>`${key}`,
      gross: of(t.amountUsd, "payment"),
      refunds: of(t.amountUsd, "refund"),
      mfee: sql<string>`coalesce(sum(case when ${t.kind} = 'refund' then -${t.marketplaceFeeUsd} else ${t.marketplaceFeeUsd} end), 0)::text`,
      pfee: sql<string>`coalesce(sum(case when ${t.kind} = 'refund' then -${t.processingFeeUsd} else ${t.processingFeeUsd} end), 0)::text`,
    })
    .from(t)
    .innerJoin(project, eq(project.id, t.projectId))
    .innerJoin(client, eq(client.id, project.clientId))
    .where(
      and(isNull(t.voidedAt), inArray(t.kind, ["payment", "refund"]), where),
    )
    .groupBy(key);
  return new Map(
    rows.map((r) => {
      const netUsd = minus(r.gross, r.refunds);
      return [
        r.key,
        {
          grossUsd: r.gross,
          refundsUsd: r.refunds,
          netUsd,
          marketplaceFeesUsd: r.mfee,
          processingFeesUsd: r.pfee,
          netAfterFeesUsd: minus(minus(netUsd, r.mfee), r.pfee),
        },
      ];
    }),
  );
}

function addCash(parts: readonly (Cash | undefined)[]): Cash {
  const of = (k: keyof Cash) => total(parts.flatMap((p) => (p ? [p[k]] : [])));
  return {
    grossUsd: of("grossUsd"),
    refundsUsd: of("refundsUsd"),
    netUsd: of("netUsd"),
    marketplaceFeesUsd: of("marketplaceFeesUsd"),
    processingFeesUsd: of("processingFeesUsd"),
    netAfterFeesUsd: of("netAfterFeesUsd"),
  };
}

/** The cost figure, or an empty one saying why there is none. */
function costOf(
  blocked: IncompleteReason | null,
  parts: readonly (CostSum | undefined)[],
): CostFigure {
  return blocked
    ? { labourCostUsd: null, complete: false, reasons: [blocked] }
    : costFigure(parts.filter((p): p is CostSum => p !== undefined));
}

/** Costs and cash profit, each with its own completeness. */
function profitOf(
  reads: Reads,
  cash: Pick<Cash, "netUsd" | "netAfterFeesUsd">,
  cost: CostFigure,
) {
  const profitReasons = [
    ...(reads.revenue ? [] : [R.revenueRestricted]),
    ...(reads.fees ? [] : [R.feesRestricted]),
    ...cost.reasons,
  ];
  const cashProfitUsd =
    profitReasons.length === 0 && cost.labourCostUsd !== null
      ? minus(cash.netAfterFeesUsd, cost.labourCostUsd)
      : null;
  return {
    labourCostUsd: cost.labourCostUsd,
    costsComplete: cost.complete,
    costReasons: cost.reasons,
    cashProfitUsd,
    cashMarginPercent:
      cashProfitUsd === null ? null : marginPercent(cashProfitUsd, cash.netUsd),
    profitComplete: cashProfitUsd !== null,
    profitReasons,
  };
}

function masked<T extends Record<string, unknown>>(
  actor: Actor,
  reads: Reads,
  row: T,
  registry: Registry,
) {
  return maskFields(
    actor,
    MODULE,
    reads.revenue ? row : { ...row, ...WITHOUT_REVENUE },
    registry,
  );
}

// ---------------------------------------------------------------- cash report

/** Group key on ledger rows and, where costs can be attributed, on time. */
const GROUP_KEYS: Readonly<
  Record<ReportGroup, { ledger: SQL; time: SQL | null }>
> = {
  month: {
    ledger: sql`to_char(${financeTransaction.occurredOn}, 'YYYY-MM')`,
    time: sql`to_char(${timeEntry.workDate}, 'YYYY-MM')`,
  },
  year: {
    ledger: sql`to_char(${financeTransaction.occurredOn}, 'YYYY')`,
    time: sql`to_char(${timeEntry.workDate}, 'YYYY')`,
  },
  project: { ledger: sql`${project.id}::text`, time: sql`${project.id}::text` },
  client: { ledger: sql`${client.id}::text`, time: sql`${client.id}::text` },
  country: {
    ledger: sql`${client.countryCode}::text`,
    time: sql`${client.countryCode}::text`,
  },
  marketplace: {
    ledger: sql`${financeTransaction.marketplaceId}::text`,
    time: null,
  },
  payment_method: {
    ledger: sql`${financeTransaction.paymentMethodId}::text`,
    time: null,
  },
};

/** Display names of groups (the ids come from rows in scope). */
async function groupLabels(
  exec: DbExecutor,
  group: ReportGroup,
  keys: readonly string[],
): Promise<Map<string, string>> {
  if (group === "month" || group === "year" || group === "country") {
    return new Map(keys.map((k) => [k, k]));
  }
  if (keys.length === 0) return new Map();
  const ids = [...keys];
  const rows =
    group === "project"
      ? await exec
          .select({
            id: project.id,
            label: sql<string>`${project.code} || ' ' || ${project.name}`,
          })
          .from(project)
          .where(inArray(project.id, ids))
      : group === "client"
        ? await exec
            .select({ id: client.id, label: client.name })
            .from(client)
            .where(inArray(client.id, ids))
        : await exec
            .select({ id: referenceItem.id, label: referenceItem.label })
            .from(referenceItem)
            .where(inArray(referenceItem.id, ids));
  return new Map(rows.map((r) => [r.id, r.label]));
}

/**
 * Payments, refunds, fees, developer costs and estimated cash profit of a
 * period per group (a null key: no country, marketplace or method). A
 * marketplace or method filter leaves costs out, since they are not
 * allocated. At most 366 days (ten years when grouped by year).
 * shortcut: groups are merged and paged in memory (one aggregated row per
 * group); page in SQL if a report ever has tens of thousands of groups.
 */
export async function cashReport(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  authorize(actor, "finance.view_reports", registry);
  const f = parseInput(cashReportSchema, input);
  assertPeriod(
    f.from,
    f.to,
    f.groupBy === "year" ? YEARLY_REPORT_MAX_DAYS : REPORT_MAX_DAYS,
  );
  const scope = reportScope(
    actor,
    registry,
    f.groupBy === "client" ||
      f.groupBy === "country" ||
      f.clientId !== null ||
      f.countryCode !== null,
  );
  const reads = readsOf(actor, registry);
  const key = GROUP_KEYS[f.groupBy];
  const blocked =
    reads.costsBlocked ??
    (key.time === null || f.marketplaceId || f.paymentMethodId
      ? R.costNotAllocated
      : null);
  const shared = and(scope.where, projectConditions(f));
  const t = financeTransaction;
  return db.transaction(async (tx) => {
    const cash = await cashSums(
      tx,
      key.ledger,
      and(
        shared,
        gte(t.occurredOn, f.from),
        lte(t.occurredOn, f.to),
        f.marketplaceId ? eq(t.marketplaceId, f.marketplaceId) : undefined,
        f.paymentMethodId
          ? eq(t.paymentMethodId, f.paymentMethodId)
          : undefined,
      ),
    );
    const costs =
      blocked === null && key.time !== null
        ? await costSums(
            tx,
            key.time,
            and(
              shared,
              gte(timeEntry.workDate, f.from),
              lte(timeEntry.workDate, f.to),
            ),
          )
        : new Map<string | null, CostSum>();
    const keys = [...new Set([...cash.keys(), ...costs.keys()])];
    const labels = await groupLabels(
      tx,
      f.groupBy,
      keys.filter((k): k is string => k !== null),
    );
    const groups = keys
      .map((k) => ({ key: k, label: k === null ? null : labels.get(k)! }))
      .sort((a, b) =>
        a.label === null
          ? 1
          : b.label === null
            ? -1
            : a.label < b.label
              ? -1
              : a.label > b.label
                ? 1
                : 0,
      );
    const row = (parts: readonly (string | null)[]) => {
      const c = addCash(parts.map((k) => cash.get(k)));
      return {
        ...c,
        ...profitOf(
          reads,
          c,
          costOf(
            blocked,
            parts.map((k) => costs.get(k)),
          ),
        ),
      };
    };
    const start = (f.page - 1) * REPORT_PAGE_SIZE;
    return {
      groupBy: f.groupBy,
      from: f.from,
      to: f.to,
      /** Payments by transaction date, costs by work date. */
      profitIsEstimate: true as const,
      companyWide: scope.companyWide,
      rows: groups
        .slice(start, start + REPORT_PAGE_SIZE)
        .map((g) => masked(actor, reads, { ...g, ...row([g.key]) }, registry)),
      hasMore: groups.length > start + REPORT_PAGE_SIZE,
      totals: scope.companyWide
        ? masked(actor, reads, row(keys), registry)
        : null,
    };
  }, SNAPSHOT);
}

// ---------------------------------------------------------------- projects

/** Finance figures plus costs and profit of whole projects. */
async function withProfit(
  tx: DbExecutor,
  reads: Reads,
  items: readonly (ProjectFigures & { code: string; name: string })[],
) {
  const costs =
    reads.costsBlocked === null && items.length > 0
      ? await costSums(
          tx,
          GROUP_KEYS.project.time!,
          inArray(
            project.id,
            items.map((i) => i.projectId),
          ),
        )
      : new Map<string | null, CostSum>();
  return items.map((i) => {
    const cost = costOf(reads.costsBlocked, [costs.get(i.projectId)]);
    const contractMinusCostsUsd =
      reads.revenue &&
      i.contractValueUsd !== null &&
      cost.labourCostUsd !== null
        ? minus(i.contractValueUsd, cost.labourCostUsd)
        : null;
    return {
      ...i,
      ...profitOf(reads, i, cost),
      /** Not final: an agreed or charged value, not received cash. */
      contractMinusCostsUsd,
      contractMarginPercent:
        contractMinusCostsUsd === null
          ? null
          : marginPercent(contractMinusCostsUsd, i.contractValueUsd!),
    };
  });
}

/**
 * Projects with their whole-life figures: contract value, amount due,
 * payments, refunds, fees, outstanding or credit, costs and profit, by
 * project code. `balance` lists outstanding payments or credits: it needs
 * revenue and Projects pricing Read and leaves out projects whose balance
 * is not known (`undetermined` says that there were some). A filtered page
 * may be short: continue while `nextAfter` is set.
 */
export async function projectReport(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  authorize(actor, "finance.view_reports", registry);
  const f = parseInput(projectReportSchema, input ?? {});
  const scope = reportScope(
    actor,
    registry,
    f.clientId !== null || f.countryCode !== null,
  );
  if (f.balance !== "any") {
    assertQueryableFields(actor, MODULE, ["outstanding"], registry);
    assertQueryableFields(actor, "projects", ["agreedAmount"], registry);
  }
  const reads = readsOf(actor, registry);
  const size = f.balance === "any" ? PROJECT_REPORT_PAGE_SIZE : SCAN_SIZE;
  return db.transaction(async (tx) => {
    const found: (ProjectFigures & { code: string; name: string })[] = [];
    let after = f.after;
    let nextAfter: string | null = null;
    let undetermined = false;
    for (let scan = 0; scan < MAX_SCANS; scan += 1) {
      const terms = await readProjectTerms(
        tx,
        and(
          scope.where,
          projectConditions(f),
          after ? gt(project.code, after) : undefined,
        ),
        size,
      );
      const figures = await projectFigures(tx, actor, terms, registry);
      for (const [i, p] of terms.entries()) {
        const item = { ...figures[i], code: p.code, name: p.name };
        after = p.code;
        if (f.balance !== "any") {
          if (item.settlementStatus === "not_set") undetermined = true;
          const wanted = f.balance === "outstanding" ? 1 : -1;
          if (
            item.outstanding === null ||
            compare(item.outstanding, "0") !== wanted
          ) {
            continue;
          }
        }
        found.push(item);
        if (found.length === PROJECT_REPORT_PAGE_SIZE) break;
      }
      nextAfter = after;
      if (found.length === PROJECT_REPORT_PAGE_SIZE) break;
      if (terms.length < size) {
        nextAfter = null;
        break;
      }
    }
    const rows = await withProfit(tx, reads, found);
    return {
      companyWide: scope.companyWide,
      rows: rows.map((r) => masked(actor, reads, r, registry)),
      nextAfter,
      undetermined,
    };
  }, SNAPSHOT);
}

// ---------------------------------------------------------------- tasks

/**
 * Task figures of one project: prices, payments that name the task, and
 * costs of its own time and of its subtree. Only tasks the viewer can see;
 * everything else is in `other` (no task, or a task they cannot see; not
 * told apart). Each time entry and payment counts for one task only, so
 * `tasks` (own figures) plus `other` is the project. Subtree figures
 * need tasks.view at All, as a hidden subtask could be missing from them.
 */
export async function taskReport(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  authorize(actor, "finance.view_reports", registry);
  const grant = authorize(actor, "finance.view", registry);
  const allTasks = authorize(actor, "tasks.view", registry).scope === "all";
  const { projectId } = parseInput(projectIdSchema, input);
  const reads = readsOf(actor, registry);
  return db.transaction(async (tx) => {
    if (!(await findProjectInScope(tx, actor, grant, projectId, registry))) {
      throw notFound(PROJECT_NOT_FOUND);
    }
    const tasks = await pricedTasks(tx, actor, [projectId], registry);
    const pricing = canField(actor, "projects", "pricing", "read", registry)
      ? await readPricing(tx, projectId)
      : undefined;
    const prices =
      pricing?.pricingModel === "task_based"
        ? rollupTaskPrices(tasks, pricing.currencyCode).values
        : null;
    const only = eq(project.id, projectId);
    const cash = await cashSums(
      tx,
      sql`${financeTransaction.taskId}::text`,
      only,
    );
    const costs =
      reads.costsBlocked === null
        ? await costSums(tx, sql`${timeEntry.taskId}::text`, only)
        : new Map<string | null, CostSum>();
    const visible = new Set<string | null>(tasks.map((t) => t.id));
    const subtree = rollupTaskCosts(
      tasks,
      new Map(
        [...costs].filter((e): e is [string, CostSum] => visible.has(e[0])),
      ),
    );
    const figures = (keys: readonly (string | null)[]) => {
      const c = addCash(keys.map((k) => cash.get(k)));
      const cost = costOf(
        reads.costsBlocked,
        keys.map((k) => costs.get(k)),
      );
      return {
        ...c,
        labourCostUsd: cost.labourCostUsd,
        costsComplete: cost.complete,
        costReasons: cost.reasons,
      };
    };
    const otherKeys = [...new Set([...cash.keys(), ...costs.keys()])].filter(
      (k) => !visible.has(k),
    );
    return {
      projectId,
      allTasksVisible: allTasks,
      /** Currency of the prices; null when they are not shown. */
      contractCurrency: prices && reads.revenue ? pricing!.currencyCode : null,
      tasks: tasks.map((t) => {
        const tree = costOf(
          reads.costsBlocked ?? (allTasks ? null : R.tasksRestricted),
          subtree.get(t.id) ?? [],
        );
        return masked(
          actor,
          reads,
          {
            taskId: t.id,
            code: t.code,
            name: t.name,
            parentTaskId: visible.has(t.parentId) ? t.parentId : null,
            cancelled: t.cancelled,
            price: prices ? t.price : null,
            // A hidden subtask's price could be missing from it.
            subtreePrice: (allTasks && prices?.get(t.id)) || null,
            ...figures([t.id]),
            subtreeLabourCostUsd: tree.labourCostUsd,
            subtreeCostsComplete: tree.complete,
            subtreeCostReasons: tree.reasons,
          },
          registry,
        );
      }),
      other: masked(actor, reads, figures(otherKeys), registry),
    };
  }, SNAPSHOT);
}

// ---------------------------------------------------------------- employees

/**
 * Developer costs per employee by work date. One employee's cost next to
 * their time gives their hourly cost, so this needs Salary Read (and the
 * employee directory at All) besides Costs Read and time access.
 */
export async function employeeCostReport(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const scope = reportScope(actor, registry, false);
  assertQueryableFields(
    actor,
    MODULE,
    ["labourCostUsd", "employeeUserId"],
    registry,
  );
  assertAllEmployees(actor, registry);
  authorize(actor, "timesheets.view_reports", registry);
  if (!financeTimeAccess(actor, registry)) {
    throw forbidden("Finance figures need time entries at the All scope.");
  }
  const f = parseInput(employeeCostReportSchema, input);
  assertPeriod(f.from, f.to, REPORT_MAX_DAYS);
  return db.transaction(async (tx) => {
    const costs = await costSums(
      tx,
      sql`${timeEntry.userId}::text`,
      and(
        scope.where,
        projectConditions(f),
        gte(timeEntry.workDate, f.from),
        lte(timeEntry.workDate, f.to),
      ),
    );
    const ids = [...costs.keys()].filter((k): k is string => k !== null);
    const people =
      ids.length === 0
        ? []
        : await tx
            .select({ id: user.id, name: user.name })
            .from(user)
            .where(inArray(user.id, ids))
            .orderBy(user.name, user.id)
            .limit(REPORT_PAGE_SIZE + 1)
            .offset((f.page - 1) * REPORT_PAGE_SIZE);
    const figure = (parts: readonly (CostSum | undefined)[]) => {
      const c = costOf(null, parts);
      return {
        labourCostUsd: c.labourCostUsd,
        costsComplete: c.complete,
        costReasons: c.reasons,
      };
    };
    return {
      from: f.from,
      to: f.to,
      companyWide: scope.companyWide,
      rows: people.slice(0, REPORT_PAGE_SIZE).map((p) => ({
        employeeUserId: p.id,
        name: p.name,
        ...figure([costs.get(p.id)]),
      })),
      hasMore: people.length > REPORT_PAGE_SIZE,
      totals: scope.companyWide ? figure([...costs.values()]) : null,
    };
  }, SNAPSHOT);
}

// ---------------------------------------------------------------- contracts

/** Every billable project matching `where` with its figures (capped). */
async function billableProjects(
  tx: DbExecutor,
  actor: Actor,
  where: SQL | undefined,
  registry: Registry,
) {
  const out: { closedOn: string | null; figures: ProjectFigures }[] = [];
  let after: string | null = null;
  for (let seen = 0; ; seen += SCAN_SIZE) {
    if (seen >= MAX_CONTRACTS) {
      throw validation("Too many projects for this report.");
    }
    const terms: Awaited<ReturnType<typeof readProjectTerms>> =
      await readProjectTerms(
        tx,
        and(where, after ? gt(project.code, after) : undefined),
        SCAN_SIZE,
      );
    const figures = await projectFigures(tx, actor, terms, registry);
    for (const [i, p] of terms.entries()) {
      after = p.code;
      if (figures[i].billable) {
        out.push({ closedOn: p.project.closedOn, figures: figures[i] });
      }
    }
    if (terms.length < SCAN_SIZE) return out;
  }
}

/**
 * Balances now, per contract currency (never converted or added across
 * currencies): contract values, charges, outstanding and overpayments of
 * the projects in scope, cancelled ones included (they keep their balance).
 * Projects whose balance is not known are left out and make the report
 * incomplete, with the reasons. Needs revenue and Projects pricing Read.
 */
export async function balanceReport(
  actor: Actor,
  registry: Registry = appRegistry,
) {
  const scope = reportScope(actor, registry, false);
  assertQueryableFields(actor, MODULE, ["outstanding"], registry);
  assertQueryableFields(actor, "projects", ["agreedAmount"], registry);
  return db.transaction(async (tx) => {
    const all = (await billableProjects(tx, actor, scope.where, registry)).map(
      (p) => p.figures,
    );
    const known = all.filter((i) => i.outstanding !== null);
    const currencies = [
      ...new Set(known.flatMap((i) => i.contractCurrency ?? [])),
    ].sort();
    return {
      companyWide: scope.companyWide,
      complete: known.length === all.length,
      reasons: [
        ...new Set(
          all.filter((i) => i.outstanding === null).flatMap((i) => i.reasons),
        ),
      ],
      rows: currencies.map((currency) => {
        const mine = known.filter((i) => i.contractCurrency === currency);
        const values = mine.flatMap((i) => i.contractValue ?? []);
        return {
          contractCurrency: currency,
          /** Fixed and task-based projects only; null when there are none. */
          contractValue: values.length > 0 ? total(values) : null,
          amountDue: total(mine.flatMap((i) => i.amountDue ?? [])),
          outstanding: total(
            mine.flatMap((i) =>
              i.outstanding !== null && compare(i.outstanding, "0") > 0
                ? i.outstanding
                : [],
            ),
          ),
          credit: total(mine.flatMap((i) => i.credit ?? [])),
        };
      }),
    };
  }, SNAPSHOT);
}

/**
 * Contract values (or charges) in USD at the contract rates: projects
 * completed in the range by completion month, and open and on-hold projects
 * now, separately. Not received cash and not recognised revenue. Cancelled
 * and non-billable projects are not in it. A group with any unknown value
 * has no sum, only reasons.
 */
export async function contractReport(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const scope = reportScope(actor, registry, false);
  assertQueryableFields(actor, MODULE, ["contractValueUsd"], registry);
  assertQueryableFields(actor, "projects", ["agreedAmount"], registry);
  const f = parseInput(contractReportSchema, input);
  assertPeriod(f.from, f.to, REPORT_MAX_DAYS);
  return db.transaction(async (tx) => {
    const groups = new Map<string, ProjectFigures[]>();
    const all = await billableProjects(
      tx,
      actor,
      and(
        scope.where,
        sql`(${project.statusCategory} in ('open', 'on_hold') or (${project.statusCategory} = 'completed'
          and ${project.actualCompletionDate} between ${f.from} and ${f.to}))`,
      ),
      registry,
    );
    for (const { closedOn, figures } of all) {
      const key = closedOn?.slice(0, 7) ?? "open";
      groups.set(key, [...(groups.get(key) ?? []), figures]);
    }
    const group = (items: readonly ProjectFigures[]) => {
      const values = items.flatMap((i) => i.contractValueUsd ?? []);
      const complete = values.length === items.length;
      return {
        projects: items.length,
        contractValueUsd: complete ? total(values) : null,
        complete,
        reasons: complete ? [] : [...new Set(items.flatMap((i) => i.reasons))],
      };
    };
    const open = groups.get("open") ?? [];
    groups.delete("open");
    return {
      from: f.from,
      to: f.to,
      companyWide: scope.companyWide,
      completedByMonth: [...groups]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([month, items]) => ({ month, ...group(items) })),
      openNow: group(open),
    };
  }, SNAPSHOT);
}
