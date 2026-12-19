// Database access shared by the finance services: scoped project lookups,
// the per-project finance lock, pricing and reference reads. No
// authorization here except the record scopes the callers pass in.
//
// Lock order (docs/DATABASE.md "Finance lock order"; the 0014 guards follow
// it and only re-acquire these locks):
//   1. lockActor()                 – actor's employee and role rows, modules
//   2. client       FOR SHARE      – a concurrent client archive waits
//   3. project      FOR SHARE      – archive, status, team and Projects
//                                    pricing changes take it FOR UPDATE
//   4. project_finance FOR UPDATE  – the per-project finance lock (created on
//                                    first use): ledger writes, settings and
//                                    pricing changes of a project run one
//                                    after the other
//   5. the record changed FOR UPDATE (payment being refunded or voided, rate
//      period, task price, project_pricing), tasks FOR SHARE
//   6. reference items, currencies FOR SHARE
// Every write runs in READ COMMITTED (the guards refuse other levels) and
// never inside a savepoint (the xmin checks would fail closed).
import "server-only";
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  sql,
} from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { instantToCompanyLocal } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import type { Grant } from "@/server/core/authz/authorize";
import { conflict, notFound, validation } from "@/server/core/authz/errors";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import type { Registry } from "@/server/core/registry";
import { client } from "../clients/schema";
import {
  type ProjectPricingModel,
  project,
  projectPricing,
  projectStatusChange,
} from "../projects/schema";
import { referenceItem } from "../reference-data/schema";
import { task } from "../tasks/schema";
import { financeTaskVisible } from "./scope-sql";
import {
  financeCurrency,
  financeTransaction,
  projectFinance,
  projectRatePeriod,
} from "./schema";

export const MODULE = "finance";

export const PROJECT_NOT_FOUND = "Project not found.";
export const TASK_NOT_FOUND = "Task not found.";
export const TRANSACTION_NOT_FOUND = "Transaction not found.";
export const ARCHIVED_CLIENT_MESSAGE =
  "This project's client is archived, so its financial records are read-only. Restore the client first.";
export const ARCHIVED_PROJECT_MESSAGE =
  "This project is archived, so its financial records are read-only. Restore the project first.";
export const STALE_MESSAGE =
  "This record was changed by someone else. Reload and try again.";

export const BILLABLE_MODELS: readonly ProjectPricingModel[] = [
  "fixed",
  "hourly",
  "task_based",
  "monthly",
];

export interface FinanceProject {
  id: string;
  clientId: string;
  statusCategory: "open" | "on_hold" | "completed" | "cancelled";
  archivedAt: Date | null;
  clientArchivedAt: Date | null;
  /** Company date of completion or cancellation, else null. */
  closedOn: string | null;
}

export interface FinanceSettings {
  billingStartMonth: string | null;
  billingEndMonth: string | null;
  billingConfirmedAt: Date | null;
  contractUsdRate: string | null;
  version: number;
}

export interface PricingRow {
  pricingModel: ProjectPricingModel;
  currencyCode: string;
  agreedAmount: string | null;
  hourlyRate: string | null;
  version: number;
}

const projectColumns = {
  id: project.id,
  clientId: project.clientId,
  statusCategory: project.statusCategory,
  archivedAt: project.archivedAt,
  actualCompletionDate: project.actualCompletionDate,
  cancelledAt: project.cancelledAt,
  clientArchivedAt: client.archivedAt,
};

function toFinanceProject(r: {
  id: string;
  clientId: string;
  statusCategory: FinanceProject["statusCategory"];
  archivedAt: Date | null;
  actualCompletionDate: string | null;
  cancelledAt: Date | null;
  clientArchivedAt: Date | null;
}): FinanceProject {
  return {
    id: r.id,
    clientId: r.clientId,
    statusCategory: r.statusCategory,
    archivedAt: r.archivedAt,
    clientArchivedAt: r.clientArchivedAt,
    closedOn:
      r.statusCategory === "completed"
        ? r.actualCompletionDate
        : r.statusCategory === "cancelled" && r.cancelledAt
          ? instantToCompanyLocal(r.cancelledAt).date
          : null,
  };
}

/**
 * A project inside the grant's record scope (which includes the actor's
 * projects.view scope), optionally share-locked. Missing and out of scope
 * are the same (undefined → NOT_FOUND for callers).
 */
export async function findProjectInScope(
  tx: DbExecutor,
  actor: Actor,
  grant: Grant,
  projectId: string,
  registry: Registry,
  lock?: "share",
): Promise<FinanceProject | undefined> {
  const q = tx
    .select(projectColumns)
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(and(eq(project.id, projectId), scopeWhere(actor, grant, registry)))
    .limit(1);
  const rows = lock ? await q.for("share", { of: project }) : await q;
  return rows[0] ? toFinanceProject(rows[0]) : undefined;
}

/**
 * Steps 2–4: the client FOR SHARE, then the project FOR SHARE (re-read
 * inside the grant's scope: a team removal may have ended visibility while
 * waiting), refusing archived clients and projects (read-only), then the
 * project's finance row FOR UPDATE (created on first use).
 */
export async function lockProjectForFinance(
  tx: DbExecutor,
  me: Actor,
  grant: Grant,
  projectId: string,
  registry: Registry,
): Promise<{ project: FinanceProject; settings: FinanceSettings }> {
  const first = await findProjectInScope(tx, me, grant, projectId, registry);
  if (!first) throw notFound(PROJECT_NOT_FOUND);
  const [c] = await tx
    .select({ archivedAt: client.archivedAt })
    .from(client)
    .where(eq(client.id, first.clientId))
    .for("share");
  const p = await findProjectInScope(
    tx,
    me,
    grant,
    projectId,
    registry,
    "share",
  );
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  if (c?.archivedAt) throw conflict(ARCHIVED_CLIENT_MESSAGE);
  if (p.archivedAt) throw conflict(ARCHIVED_PROJECT_MESSAGE);
  await tx
    .insert(projectFinance)
    .values({ projectId, createdBy: me.userId, updatedBy: me.userId })
    .onConflictDoNothing();
  const [s] = await tx
    .select({
      billingStartMonth: projectFinance.billingStartMonth,
      billingEndMonth: projectFinance.billingEndMonth,
      billingConfirmedAt: projectFinance.billingConfirmedAt,
      contractUsdRate: projectFinance.contractUsdRate,
      version: projectFinance.version,
    })
    .from(projectFinance)
    .where(eq(projectFinance.projectId, projectId))
    .for("update");
  return { project: p, settings: s };
}

/** The project's finance settings (no lock), or the defaults. */
export async function readSettings(
  tx: DbExecutor,
  projectId: string,
): Promise<FinanceSettings | null> {
  const [s] = await tx
    .select({
      billingStartMonth: projectFinance.billingStartMonth,
      billingEndMonth: projectFinance.billingEndMonth,
      billingConfirmedAt: projectFinance.billingConfirmedAt,
      contractUsdRate: projectFinance.contractUsdRate,
      version: projectFinance.version,
    })
    .from(projectFinance)
    .where(eq(projectFinance.projectId, projectId));
  return s ?? null;
}

export async function readPricing(
  tx: DbExecutor,
  projectId: string,
  lock?: "share" | "update",
): Promise<PricingRow | undefined> {
  const q = tx
    .select({
      pricingModel: projectPricing.pricingModel,
      currencyCode: projectPricing.currencyCode,
      agreedAmount: projectPricing.agreedAmount,
      hourlyRate: projectPricing.hourlyRate,
      version: projectPricing.version,
    })
    .from(projectPricing)
    .where(eq(projectPricing.projectId, projectId));
  const rows = lock ? await q.for(lock) : await q;
  return rows[0];
}

/** A project with its pricing and finance settings (reports). */
export interface ProjectTerms {
  project: FinanceProject;
  code: string;
  name: string;
  pricing: PricingRow | undefined;
  settings: FinanceSettings | null;
}

/**
 * Projects matching `where` (conditions on the unaliased `project` and
 * `client`; the caller puts the record scope in it) with their terms, by
 * project code.
 */
export async function readProjectTerms(
  tx: DbExecutor,
  where: SQL | undefined,
  limit: number,
): Promise<ProjectTerms[]> {
  const rows = await tx
    .select({
      ...projectColumns,
      code: project.code,
      name: project.name,
      pricing: projectPricing,
      settings: projectFinance,
    })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .leftJoin(projectPricing, eq(projectPricing.projectId, project.id))
    .leftJoin(projectFinance, eq(projectFinance.projectId, project.id))
    .where(where)
    .orderBy(asc(project.code))
    .limit(limit);
  return rows.map((r) => ({
    project: toFinanceProject(r),
    code: r.code,
    name: r.name,
    pricing: r.pricing ?? undefined,
    settings: r.settings,
  }));
}

/** Active (not voided) rate periods of a kind, oldest first per project. */
export async function readRatePeriods(
  tx: DbExecutor,
  projectIds: readonly string[],
  kind: "hourly_rate" | "monthly_amount",
) {
  if (projectIds.length === 0) return [];
  return tx
    .select({
      projectId: projectRatePeriod.projectId,
      id: projectRatePeriod.id,
      effectiveFrom: projectRatePeriod.effectiveFrom,
      amount: projectRatePeriod.amount,
      currencyCode: projectRatePeriod.currencyCode,
      version: projectRatePeriod.version,
    })
    .from(projectRatePeriod)
    .where(
      and(
        inArray(projectRatePeriod.projectId, [...projectIds]),
        eq(projectRatePeriod.rateKind, kind),
        isNull(projectRatePeriod.voidedAt),
      ),
    )
    .orderBy(asc(projectRatePeriod.effectiveFrom));
}

/** Status history of projects, newest first (for reopenState). */
export async function readStatusChanges(
  tx: DbExecutor,
  projectIds: readonly string[],
) {
  if (projectIds.length === 0) return [];
  return tx
    .select({
      projectId: projectStatusChange.projectId,
      fromCategory: projectStatusChange.fromCategory,
      toCategory: projectStatusChange.toCategory,
      actualCompletionDate: projectStatusChange.actualCompletionDate,
      cancelledAt: projectStatusChange.cancelledAt,
      changedAt: projectStatusChange.changedAt,
    })
    .from(projectStatusChange)
    .where(inArray(projectStatusChange.projectId, [...projectIds]))
    .orderBy(desc(projectStatusChange.changedAt));
}

/**
 * Closing history for monthly billing: the latest closing month before the
 * project was last reopened, and whether a reopening happened after the
 * billing months were last confirmed. `changes`: one project, newest first.
 */
export function reopenState(
  changes: Awaited<ReturnType<typeof readStatusChanges>>,
  confirmedAt: Date | null,
): { lastClosedMonth: string | null; reopenedAfterConfirmation: boolean } {
  const reopen = changes.find(
    (c) =>
      (c.fromCategory === "completed" || c.fromCategory === "cancelled") &&
      (c.toCategory === "open" || c.toCategory === "on_hold"),
  );
  if (!reopen)
    return { lastClosedMonth: null, reopenedAfterConfirmation: false };
  const closing = changes.find(
    (c) =>
      c.changedAt <= reopen.changedAt &&
      (c.toCategory === "completed" || c.toCategory === "cancelled"),
  );
  const closedDate =
    closing?.toCategory === "completed"
      ? closing.actualCompletionDate
      : closing?.cancelledAt
        ? instantToCompanyLocal(closing.cancelledAt).date
        : null;
  return {
    lastClosedMonth: closedDate ? `${closedDate.slice(0, 7)}-01` : null,
    reopenedAfterConfirmation:
      confirmedAt === null || reopen.changedAt > confirmedAt,
  };
}

/** The currency is active for new financial records (row FOR SHARE). */
export async function assertActiveCurrency(
  tx: DbExecutor,
  code: string,
  path: string,
): Promise<void> {
  const [r] = await tx
    .select({ isActive: financeCurrency.isActive })
    .from(financeCurrency)
    .where(eq(financeCurrency.code, code))
    .for("share");
  if (!r?.isActive) {
    throw validation("This currency is not active for new records.", {
      issues: [{ path, message: "Choose an active currency." }],
    });
  }
}

/** An active reference item of the category (FOR SHARE), else VALIDATION. */
export async function assertActiveItem(
  tx: DbExecutor,
  id: string,
  category: "marketplace" | "payment_method",
  path: string,
): Promise<void> {
  const [r] = await tx
    .select({ isActive: referenceItem.isActive })
    .from(referenceItem)
    .where(and(eq(referenceItem.id, id), eq(referenceItem.category, category)))
    .for("share");
  if (!r?.isActive) {
    const label = category === "marketplace" ? "marketplace" : "payment method";
    throw validation(`Choose an active ${label}.`, {
      issues: [{ path, message: `Choose an active ${label}.` }],
    });
  }
}

/**
 * A task of the project that the actor can see (tasks.view inside
 * projects.view; Tasks disabled = none), locked FOR SHARE. Hidden and
 * missing tasks are the same NOT_FOUND.
 */
export async function lockVisibleTask(
  tx: DbExecutor,
  me: Actor,
  projectId: string,
  taskId: string,
  registry: Registry,
) {
  const subject = scopeSubject(me, registry);
  const [r] = await tx
    .select({
      id: task.id,
      parentTaskId: task.parentTaskId,
      statusCategory: task.statusCategory,
    })
    .from(task)
    .where(
      and(
        eq(task.id, taskId),
        eq(task.projectId, projectId),
        financeTaskVisible(task.id, subject),
      ),
    )
    .for("share");
  if (!r) throw notFound(TASK_NOT_FOUND);
  return r;
}

/** A transaction inside the grant's scope (joined to its project). */
export async function findTransactionInScope(
  tx: DbExecutor,
  actor: Actor,
  grant: Grant,
  id: string,
  registry: Registry,
  lock?: "update",
) {
  const q = tx
    .select({ t: financeTransaction })
    .from(financeTransaction)
    .innerJoin(project, eq(project.id, financeTransaction.projectId))
    .where(
      and(eq(financeTransaction.id, id), scopeWhere(actor, grant, registry)),
    )
    .limit(1);
  const rows = lock
    ? await q.for("update", { of: financeTransaction })
    : await q;
  return rows[0]?.t;
}

export type TransactionRow = typeof financeTransaction.$inferSelect;

/** Active ledger rows of a project (ids, for confirmation fingerprints). */
export async function activeLedgerIds(
  tx: DbExecutor,
  projectId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ id: financeTransaction.id })
    .from(financeTransaction)
    .where(
      and(
        eq(financeTransaction.projectId, projectId),
        isNull(financeTransaction.voidedAt),
      ),
    );
  return rows.map((r) => r.id);
}

/** Sums of projects' active ledgers, per project and kind (stored values). */
export async function ledgerTotals(
  tx: DbExecutor,
  projectIds: readonly string[],
  excludeId?: string,
) {
  if (projectIds.length === 0) return [];
  return tx
    .select({
      projectId: financeTransaction.projectId,
      kind: financeTransaction.kind,
      contractCurrency: financeTransaction.contractCurrency,
      settled: sql<string>`coalesce(sum(${financeTransaction.settledAmount}), 0)::text`,
      usd: sql<string>`coalesce(sum(${financeTransaction.amountUsd}), 0)::text`,
      mfeeUsd: sql<string>`coalesce(sum(${financeTransaction.marketplaceFeeUsd}), 0)::text`,
      pfeeUsd: sql<string>`coalesce(sum(${financeTransaction.processingFeeUsd}), 0)::text`,
      n: sql<number>`count(*)::int`,
    })
    .from(financeTransaction)
    .where(
      and(
        inArray(financeTransaction.projectId, [...projectIds]),
        isNull(financeTransaction.voidedAt),
        excludeId ? sql`${financeTransaction.id} <> ${excludeId}` : undefined,
      ),
    )
    .groupBy(
      financeTransaction.projectId,
      financeTransaction.kind,
      financeTransaction.contractCurrency,
    );
}
