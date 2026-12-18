// Activity history of one task or one milestone (T10): audit entries whose
// entity is that task or milestone. Reuses the T3 audit integration:
// - task: tasks.view_activity, and the task inside BOTH the actor's
//   tasks.view and tasks.view_activity scopes (project scope included);
// - milestone: tasks.view_activity, and the milestone of a project inside
//   the actor's projects.view scope (milestones have no owner or assignee,
//   so a narrower view_activity scope only reaches them through Projects,
//   as for the global audit log);
// - missing and out of scope give the same not-found;
// - payloads pass through the registry redaction: description and comment
//   text never appear (they are never written either), and project, client,
//   other task and milestone ids only for readers who can see them. No
//   e-mail addresses: only the actor's display name is joined.
import "server-only";
import { and, count, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { maskAuditPayload, redactAuditPayloads } from "../audit/service";
import { TASK_ACTIVITY_PAGE_SIZE } from "./constants";
import { findMilestoneInScope, findTaskInScope } from "./repository";
import { milestoneActivitySchema, taskActivitySchema } from "./validation";

export interface TaskActivityEntry {
  id: string;
  occurredAt: Date;
  action: string;
  actorUserId: string | null;
  actorName: string | null;
  actorType: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface ActivityPage {
  rows: TaskActivityEntry[];
  total: number;
  page: number;
  pageSize: number;
}

async function entriesOf(
  actor: Actor,
  entityType: "task" | "milestone",
  entityId: string,
  page: number,
  registry: Registry,
): Promise<ActivityPage> {
  const where = and(
    eq(auditLog.entityType, entityType),
    eq(auditLog.entityId, entityId),
  );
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
    .limit(TASK_ACTIVITY_PAGE_SIZE)
    .offset((page - 1) * TASK_ACTIVITY_PAGE_SIZE);
  const entries = rows.map(({ entry, actorName }) => ({
    id: entry.id,
    occurredAt: entry.occurredAt,
    action: entry.action,
    actorUserId: entry.actorUserId,
    actorName: actorName ?? null,
    actorType: entry.actorType,
    entityType,
    before: maskAuditPayload(actor, entityType, entry.before ?? null, registry),
    after: maskAuditPayload(actor, entityType, entry.after ?? null, registry),
  }));
  const redacted = await redactAuditPayloads(actor, entries, registry);
  return {
    rows: redacted.map(({ entityType: _t, ...e }) => {
      void _t;
      return e;
    }),
    total: Number(total),
    page,
    pageSize: TASK_ACTIVITY_PAGE_SIZE,
  };
}

export async function listTaskActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<ActivityPage> {
  const activityGrant = authorize(actor, "tasks.view_activity", registry);
  const viewGrant = authorize(actor, "tasks.view", registry);
  const { taskId, page } = parseInput(taskActivitySchema, input);
  const inView = await findTaskInScope(db, actor, viewGrant, taskId, registry);
  const inActivity =
    inView &&
    (await findTaskInScope(db, actor, activityGrant, taskId, registry));
  if (!inView || !inActivity) throw notFound("Task not found.");
  return entriesOf(actor, "task", taskId, page, registry);
}

export async function listMilestoneActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<ActivityPage> {
  authorize(actor, "tasks.view_activity", registry);
  authorize(actor, "tasks.view", registry);
  const { milestoneId, page } = parseInput(milestoneActivitySchema, input);
  const m = await findMilestoneInScope(db, actor, milestoneId, registry);
  if (!m) throw notFound("Milestone not found.");
  return entriesOf(actor, "milestone", milestoneId, page, registry);
}
