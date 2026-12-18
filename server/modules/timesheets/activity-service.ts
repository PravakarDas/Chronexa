// Activity history of one time entry, one set of planned hours and one
// project's billing default (TS5). Reuses the audit integration:
// - entry: timesheets.view_activity, and the entry inside BOTH the actor's
//   timesheets.view and timesheets.view_activity scopes;
// - planned hours: timesheets.view_activity, and the project (and task)
//   visible to the actor;
// - billing default: timesheets.view_activity, the project visible and
//   billing Read;
// - missing and out of scope give the same not-found;
// - payloads pass through field masking (billing, client_hours, estimates)
//   and the registry redaction: descriptions and reasons never appear (they
//   are never written either), and project, client, task and entry ids only
//   for readers who can see them. No e-mail addresses: only the actor's
//   display name is joined.
import "server-only";
import { and, count, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { assertQueryableFields } from "@/server/core/authz/fields";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { maskAuditPayload, redactAuditPayloads } from "../audit/service";
import { TIME_ACTIVITY_PAGE_SIZE } from "./constants";
import {
  ENTRY_NOT_FOUND,
  PROJECT_NOT_FOUND,
  TASK_NOT_FOUND,
  findEntryInScope,
  findVisibleProject,
  visibleTasks,
} from "./repository";
import { timeBudget } from "./schema";
import { entryActivitySchema, plannedActivitySchema } from "./validation";

type EntityType = "time_entry" | "time_budget" | "project_time_setting";

export interface TimeActivityEntry {
  id: string;
  occurredAt: Date;
  action: string;
  actorUserId: string | null;
  actorName: string | null;
  actorType: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface TimeActivityPage {
  rows: TimeActivityEntry[];
  total: number;
  page: number;
  pageSize: number;
}

const EMPTY = (page: number): TimeActivityPage => ({
  rows: [],
  total: 0,
  page,
  pageSize: TIME_ACTIVITY_PAGE_SIZE,
});

async function entriesOf(
  actor: Actor,
  entityType: EntityType,
  entityId: string,
  page: number,
  registry: Registry,
): Promise<TimeActivityPage> {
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
    .limit(TIME_ACTIVITY_PAGE_SIZE)
    .offset((page - 1) * TIME_ACTIVITY_PAGE_SIZE);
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
    pageSize: TIME_ACTIVITY_PAGE_SIZE,
  };
}

export async function listEntryActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<TimeActivityPage> {
  const activityGrant = authorize(actor, "timesheets.view_activity", registry);
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const { entryId, page } = parseInput(entryActivitySchema, input);
  const inView = await findEntryInScope(
    db,
    actor,
    viewGrant,
    entryId,
    registry,
  );
  const inActivity =
    inView &&
    (await findEntryInScope(db, actor, activityGrant, entryId, registry));
  if (!inView || !inActivity) throw notFound(ENTRY_NOT_FOUND);
  return entriesOf(actor, "time_entry", entryId, page, registry);
}

export async function listPlannedActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<TimeActivityPage> {
  authorize(actor, "timesheets.view_activity", registry);
  authorize(actor, "timesheets.view", registry);
  const { projectId, taskId, page } = parseInput(plannedActivitySchema, input);
  const p = await findVisibleProject(db, actor, projectId, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  if (taskId) {
    const t = await visibleTasks(db, actor, [taskId], registry);
    if (t.get(taskId)?.projectId !== p.id) throw notFound(TASK_NOT_FOUND);
  }
  const [row] = await db
    .select({ id: timeBudget.id })
    .from(timeBudget)
    .where(
      taskId
        ? eq(timeBudget.taskId, taskId)
        : and(eq(timeBudget.projectId, p.id), isNull(timeBudget.taskId)),
    );
  if (!row) return EMPTY(page);
  return entriesOf(actor, "time_budget", row.id, page, registry);
}

export async function listBillingDefaultActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<TimeActivityPage> {
  authorize(actor, "timesheets.view_activity", registry);
  authorize(actor, "timesheets.view", registry);
  assertQueryableFields(actor, "timesheets", ["billableByDefault"], registry);
  const { projectId, page } = parseInput(plannedActivitySchema, input);
  const p = await findVisibleProject(db, actor, projectId, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  return entriesOf(actor, "project_time_setting", p.id, page, registry);
}
