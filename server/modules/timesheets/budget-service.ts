// Planned hours and the project billing default (TS5).
//
// Planned hours (proposed, approved, estimated) belong to a project (task
// null) or to one task or subtask of it. Each value is unset (null) or an
// explicit number of minutes (0 allowed); missing values are never zero.
// Writing needs timesheets.plan_hours plus Edit on the value's field group:
// client_hours (proposed, approved) or estimates (estimated). Reading needs
// timesheets.view (any scope) plus Read on the group; the project must be
// visible, and for task values the task too (tasks.view). The own-entry
// read exception never applies here.
//
// The billing default decides the classification of new entries created by
// people without billing Edit. Writing needs timesheets.plan_hours plus
// billing Edit; reading needs billing Read.
//
// Archived projects and projects of archived clients are read-only;
// completed and cancelled projects can still be corrected. Optimistic
// versions: expectedVersion null means "nothing exists yet".
import "server-only";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import { conflict, notFound, validation } from "@/server/core/authz/errors";
import { assertWritableFields, canField } from "@/server/core/authz/fields";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { DEFAULT_BILLABLE } from "./constants";
import { rethrowTimeError } from "./errors";
import {
  MODULE,
  PROJECT_NOT_FOUND,
  STALE_PLANNED_MESSAGE,
  STALE_SETTING_MESSAGE,
  TASK_NOT_FOUND,
  findVisibleProject,
  lockProjectForTime,
  lockTasksForTime,
  visibleTasks,
} from "./repository";
import { projectTimeSetting, timeBudget } from "./schema";
import {
  PLANNED_FIELDS,
  type PlannedField,
  plannedRefSchema,
  presentKeys,
  setBillingDefaultSchema,
  setPlannedHoursSchema,
} from "./validation";

/** Planned values the viewer may read; unreadable ones are absent. */
export interface PlannedHoursView {
  projectId: string;
  taskId: string | null;
  /** null when no planned hours were ever recorded. */
  version: number | null;
  proposedMinutes?: number | null;
  approvedMinutes?: number | null;
  estimatedMinutes?: number | null;
  updatedAt: Date | null;
  allowed: { edit: PlannedField[] };
}

/** Field group of each planned value. */
const GROUP: Readonly<Record<PlannedField, "client_hours" | "estimates">> = {
  proposedMinutes: "client_hours",
  approvedMinutes: "client_hours",
  estimatedMinutes: "estimates",
};

export function readablePlannedFields(
  actor: Actor,
  registry: Registry,
): PlannedField[] {
  return PLANNED_FIELDS.filter((f) =>
    canField(actor, MODULE, GROUP[f], "read", registry),
  );
}

function editablePlannedFields(
  actor: Actor,
  registry: Registry,
): PlannedField[] {
  return PLANNED_FIELDS.filter((f) =>
    canField(actor, MODULE, GROUP[f], "edit", registry),
  );
}

/** Masks a planned-hours row to the viewer's readable values. */
export function maskPlanned(
  actor: Actor,
  row: Partial<Record<PlannedField, number | null>>,
  registry: Registry,
): Partial<Record<PlannedField, number | null>> {
  const out: Partial<Record<PlannedField, number | null>> = {};
  for (const f of readablePlannedFields(actor, registry))
    out[f] = row[f] ?? null;
  return out;
}

function budgetWhere(projectId: string, taskId: string | null) {
  return taskId
    ? eq(timeBudget.taskId, taskId)
    : and(eq(timeBudget.projectId, projectId), isNull(timeBudget.taskId));
}

export async function getPlannedHours(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PlannedHoursView> {
  authorize(actor, "timesheets.view", registry);
  const { projectId, taskId } = parseInput(plannedRefSchema, input);
  const p = await findVisibleProject(db, actor, projectId, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  if (taskId) {
    const t = await visibleTasks(db, actor, [taskId], registry);
    if (t.get(taskId)?.projectId !== p.id) throw notFound(TASK_NOT_FOUND);
  }
  const [row] = await db
    .select({
      version: timeBudget.version,
      proposedMinutes: timeBudget.proposedMinutes,
      approvedMinutes: timeBudget.approvedMinutes,
      estimatedMinutes: timeBudget.estimatedMinutes,
      updatedAt: timeBudget.updatedAt,
    })
    .from(timeBudget)
    .where(budgetWhere(p.id, taskId));
  const mayPlan =
    p.archivedAt === null && can(actor, "timesheets.plan_hours", registry);
  return {
    projectId: p.id,
    taskId,
    version: row?.version ?? null,
    ...maskPlanned(actor, row ?? {}, registry),
    updatedAt: row?.updatedAt ?? null,
    allowed: { edit: mayPlan ? editablePlannedFields(actor, registry) : [] },
  };
}

export async function setPlannedHours(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "timesheets.plan_hours", registry);
  const data = parseInput(setPlannedHoursSchema, input);
  const present = presentKeys(input, PLANNED_FIELDS);
  if (present.length === 0) throw validation("Nothing to change.");
  const changes: Partial<Record<PlannedField, number | null>> = {};
  for (const f of present) changes[f] = data[f] ?? null;
  assertWritableFields(actor, MODULE, changes, registry);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "timesheets.plan_hours", registry);
      authorize(me, "timesheets.view", registry);
      assertWritableFields(me, MODULE, changes, registry);
      const p = await lockProjectForTime(tx, me, data.projectId, registry);
      if (data.taskId) {
        await lockTasksForTime(
          tx,
          me,
          [data.taskId],
          [{ taskId: data.taskId, projectId: p.id }],
          registry,
        );
      }
      const [row] = await tx
        .select()
        .from(timeBudget)
        .where(budgetWhere(p.id, data.taskId))
        .for("update");
      if ((row?.version ?? null) !== data.expectedVersion) {
        throw conflict(STALE_PLANNED_MESSAGE);
      }
      const before = row
        ? Object.fromEntries(present.map((f) => [f, row[f]]))
        : Object.fromEntries(present.map((f) => [f, null]));
      const changed = present.filter((f) => before[f] !== changes[f]);
      if (row && changed.length === 0) return { version: row.version };

      let version: number;
      let budgetId: string;
      if (row) {
        const [u] = await tx
          .update(timeBudget)
          .set({
            ...changes,
            version: row.version + 1,
            updatedBy: me.userId,
            updatedAt: sql`now()`,
          })
          .where(eq(timeBudget.id, row.id))
          .returning({ id: timeBudget.id, version: timeBudget.version });
        version = u.version;
        budgetId = u.id;
      } else {
        const [ins] = await tx
          .insert(timeBudget)
          .values({
            projectId: p.id,
            taskId: data.taskId,
            ...changes,
            createdBy: me.userId,
            updatedBy: me.userId,
          })
          .returning({ id: timeBudget.id, version: timeBudget.version });
        version = ins.version;
        budgetId = ins.id;
      }
      const pick = (o: Record<string, unknown>) =>
        Object.fromEntries(changed.map((f) => [f, o[f] ?? null]));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: row ? "time_budget.updated" : "time_budget.created",
        entityType: "time_budget",
        entityId: budgetId,
        before: row
          ? { projectId: p.id, taskId: data.taskId, ...pick(before) }
          : null,
        after: { projectId: p.id, taskId: data.taskId, ...pick(changes) },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowTimeError(e);
  }
}

export interface BillingDefaultView {
  projectId: string;
  version: number | null;
  /** Present only with billing Read. */
  billableByDefault?: boolean;
  allowed: { edit: boolean };
}

export async function getBillingDefault(
  actor: Actor,
  projectId: unknown,
  registry: Registry = appRegistry,
): Promise<BillingDefaultView> {
  authorize(actor, "timesheets.view", registry);
  const { projectId: id } = parseInput(plannedRefSchema, { projectId });
  const p = await findVisibleProject(db, actor, id, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  const [row] = await db
    .select({
      version: projectTimeSetting.version,
      billable: projectTimeSetting.billableByDefault,
    })
    .from(projectTimeSetting)
    .where(eq(projectTimeSetting.projectId, p.id));
  const read = canField(actor, MODULE, "billing", "read", registry);
  return {
    projectId: p.id,
    version: row?.version ?? null,
    ...(read ? { billableByDefault: row?.billable ?? DEFAULT_BILLABLE } : {}),
    allowed: {
      edit:
        p.archivedAt === null &&
        can(actor, "timesheets.plan_hours", registry) &&
        canField(actor, MODULE, "billing", "edit", registry),
    },
  };
}

export async function setBillingDefault(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "timesheets.plan_hours", registry);
  const data = parseInput(setBillingDefaultSchema, input);
  assertWritableFields(
    actor,
    MODULE,
    { billableByDefault: data.billableByDefault },
    registry,
  );
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "timesheets.plan_hours", registry);
      authorize(me, "timesheets.view", registry);
      assertWritableFields(
        me,
        MODULE,
        { billableByDefault: data.billableByDefault },
        registry,
      );
      const p = await lockProjectForTime(tx, me, data.projectId, registry);
      const [row] = await tx
        .select()
        .from(projectTimeSetting)
        .where(eq(projectTimeSetting.projectId, p.id))
        .for("update");
      if ((row?.version ?? null) !== data.expectedVersion) {
        throw conflict(STALE_SETTING_MESSAGE);
      }
      const previous = row?.billableByDefault ?? DEFAULT_BILLABLE;
      if (row && previous === data.billableByDefault)
        return { version: row.version };
      let version: number;
      if (row) {
        const [u] = await tx
          .update(projectTimeSetting)
          .set({
            billableByDefault: data.billableByDefault,
            version: row.version + 1,
            updatedBy: me.userId,
            updatedAt: sql`now()`,
          })
          .where(eq(projectTimeSetting.projectId, p.id))
          .returning({ version: projectTimeSetting.version });
        version = u.version;
      } else {
        const [ins] = await tx
          .insert(projectTimeSetting)
          .values({
            projectId: p.id,
            billableByDefault: data.billableByDefault,
            createdBy: me.userId,
            updatedBy: me.userId,
          })
          .returning({ version: projectTimeSetting.version });
        version = ins.version;
      }
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project_time_setting.updated",
        entityType: "project_time_setting",
        entityId: p.id,
        before: { projectId: p.id, billableByDefault: previous },
        after: { projectId: p.id, billableByDefault: data.billableByDefault },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowTimeError(e);
  }
}
