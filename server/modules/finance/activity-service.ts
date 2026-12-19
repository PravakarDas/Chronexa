// Activity history of one ledger record, or of a project's financial
// records together (payments, refunds, exemptions, rates, billing settings,
// task prices and fee rules of the project). As the other modules' history:
// - finance.view_activity AND finance.view, each covering the project;
// - payloads pass through the field masking and the registry redaction, so
//   amounts need their field groups, reason and note text never appears, and
//   ids only for readers who can see the record;
// - prices and fee rules of tasks the viewer cannot see are left out (and
//   not counted).
// Salary and cost events belong to no project: the audit log shows them.
import "server-only";
import { and, count, desc, eq, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { scopeSubject } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { maskAuditPayload, redactAuditPayloads } from "../audit/service";
import { FINANCE_ACTIVITY_PAGE_SIZE } from "./constants";
import {
  PROJECT_NOT_FOUND,
  TRANSACTION_NOT_FOUND,
  findProjectInScope,
  findTransactionInScope,
} from "./repository";
import {
  financeFeeRule,
  financeTransaction,
  projectRatePeriod,
  taskPrice,
} from "./schema";
import { financeTaskVisible } from "./scope-sql";
import { financeActivitySchema } from "./validation";

export async function listFinanceActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const view = authorize(actor, "finance.view", registry);
  const activity = authorize(actor, "finance.view_activity", registry);
  const f = parseInput(financeActivitySchema, input);
  for (const grant of [view, activity]) {
    if (!(await findProjectInScope(db, actor, grant, f.projectId, registry))) {
      throw notFound(PROJECT_NOT_FOUND);
    }
  }
  let where;
  if (f.transactionId) {
    const t = await findTransactionInScope(
      db,
      actor,
      view,
      f.transactionId,
      registry,
    );
    if (t?.projectId !== f.projectId) throw notFound(TRANSACTION_NOT_FOUND);
    where = and(
      eq(auditLog.entityType, "finance_transaction"),
      eq(auditLog.entityId, t.id),
    );
  } else {
    const subject = scopeSubject(actor, registry);
    const ids = {
      finance_transaction: sql`select ${financeTransaction.id}::text from ${financeTransaction} where ${financeTransaction.projectId} = ${f.projectId}`,
      project_rate_period: sql`select ${projectRatePeriod.id}::text from ${projectRatePeriod} where ${projectRatePeriod.projectId} = ${f.projectId}`,
      task_price: sql`select ${taskPrice.taskId}::text from ${taskPrice} where ${taskPrice.projectId} = ${f.projectId} and ${financeTaskVisible(taskPrice.taskId, subject)}`,
      finance_fee_rule: sql`select ${financeFeeRule.id}::text from ${financeFeeRule} where ${financeFeeRule.projectId} = ${f.projectId} and (${financeFeeRule.taskId} is null or ${financeTaskVisible(financeFeeRule.taskId, subject)})`,
    };
    where = or(
      and(
        eq(auditLog.entityType, "project_finance"),
        eq(auditLog.entityId, f.projectId),
      ),
      ...Object.entries(ids).map(([type, list]) =>
        and(
          eq(auditLog.entityType, type),
          sql`${auditLog.entityId} in (${list})`,
        ),
      ),
    );
  }
  const [{ total }] = await db
    .select({ total: count() })
    .from(auditLog)
    .where(where);
  const rows = await db
    .select({ entry: auditLog, actorName: user.name })
    .from(auditLog)
    .leftJoin(user, eq(user.id, auditLog.actorUserId))
    .where(where)
    .orderBy(desc(auditLog.occurredAt), desc(auditLog.id))
    .limit(FINANCE_ACTIVITY_PAGE_SIZE)
    .offset((f.page - 1) * FINANCE_ACTIVITY_PAGE_SIZE);
  const mask = (type: string, payload: Record<string, unknown> | null) =>
    maskAuditPayload(actor, type, payload, registry);
  const entries = await redactAuditPayloads(
    actor,
    rows.map(({ entry: e, actorName }) => ({
      id: e.id,
      occurredAt: e.occurredAt,
      action: e.action,
      actorName: actorName ?? null,
      actorType: e.actorType,
      entityType: e.entityType,
      before: mask(e.entityType, e.before ?? null),
      after: mask(e.entityType, e.after ?? null),
    })),
    registry,
  );
  return {
    rows: entries,
    total: Number(total),
    page: f.page,
    pageSize: FINANCE_ACTIVITY_PAGE_SIZE,
  };
}
