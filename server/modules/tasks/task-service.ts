// Tasks: create, edit, read and list (T6). Every task belongs to one project
// for ever; its client is always the project's client.
//
// Rules (BUSINESS_RULES.md "Tasks and milestones", plan C1–C6):
// - reads need tasks.view; the record scope (Own / Assigned / All) is always
//   intersected with the viewer's projects.view scope (C2). Out-of-scope and
//   missing tasks are both NOT_FOUND;
// - creating needs tasks.create in a visible, open (not completed or
//   cancelled), non-archived project of a non-archived client, whose owner
//   is active (C3). New tasks start in the default status;
// - the owner is the creator by default; choosing anyone else (on create or
//   later, with tasks.update) needs tasks.view at All. A chosen owner must be
//   eligible: active, and the project owner or a current team member.
//   Completed and cancelled tasks keep their owner (history);
// - subtasks stay in their parent's project, at most 10 levels (C1), never
//   under a completed or cancelled task, never in a cycle; the parent must
//   be visible to the actor;
// - a task links to at most one open milestone of its project;
// - due after the milestone's due date or the project deadline is a warning,
//   never a refusal; due must not be before start;
// - making a task client-visible or hiding it needs tasks.manage_visibility
//   besides create or update (visibility-service.ts changes only that);
// - client notes (the text clients read) need tasks.manage_client_notes
//   besides create or update, and have their own audit entry
//   (client-notes-service.ts changes only them);
// - descriptions (Markdown, up to 20,000 characters) are never written to
//   the audit log, only that they changed;
// - a task's client is named only to viewers whose clients.view covers it.
// Status changes, cancellation and reopening are the task lifecycle (T8);
// assignees are assignment-service.ts (T7). The database (migration 0009)
// enforces every rule above again.
//
// Lock order (repository.ts): actor → client FOR SHARE → project FOR SHARE →
// task FOR UPDATE → related tasks FOR SHARE (id order) → status, milestone and
// employee rows FOR SHARE.
import "server-only";
import {
  type SQL,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type DbExecutor, db } from "@/db";
import { user } from "@/db/schema";
import { addDays, companyToday } from "@/lib/company-time";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { type Grant, authorize, can } from "@/server/core/authz/authorize";
import {
  conflict,
  forbidden,
  notFound,
  validation,
} from "@/server/core/authz/errors";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import { client } from "../clients/schema";
import { PRIORITY_RANK } from "../projects/constants";
import { userNames, visibleClientCondition } from "../projects/repository";
import {
  type ProjectPriority,
  type RecordVisibility,
  project,
} from "../projects/schema";
import { CLIENT_NOTES_KEY, auditClientNotes } from "./client-notes-service";
import {
  MAX_TASK_DEPTH,
  OPEN_TASK_CATEGORIES,
  TASK_BOARD_CLOSED_LIMIT,
  TASK_BOARD_OPEN_LIMIT,
  TASK_DB_MESSAGES,
  TASK_PAGE_SIZE,
} from "./constants";
import { TASK_GUARD_MESSAGES } from "./errors";
import {
  type ProjectState,
  type TaskRecord,
  defaultTaskStatus,
  findTaskInScope,
  findVisibleProject,
  lockEligibility,
  lockMilestoneShared,
  lockProjectForTaskChange,
  lockRelatedTasksShared,
  lockTaskForChange,
  projectDeadline,
  rethrowTaskError,
} from "./repository";
import {
  type TaskStatusCategory,
  milestone,
  task,
  taskAssignment,
  taskStatus,
} from "./schema";
import {
  TASK_FIELDS,
  type TaskField,
  createTaskSchema,
  listTasksSchema,
  presentKeys,
  projectIdSchema,
  taskBoardSchema,
  taskIdSchema,
  updateTaskSchema,
} from "./validation";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const ownerUser = alias(user, "task_owner_user");
const TEXT_FIELDS = new Set<TaskField>(["description"]);

export const OWNER_NEEDS_ALL_MESSAGE =
  "Choosing another owner needs access to all tasks.";
export const CLOSED_TASK_OWNER_MESSAGE =
  "Completed and cancelled tasks keep their owner. Reopen the task first.";
export const CREATOR_NOT_ELIGIBLE_MESSAGE =
  "You are not the project owner or on its team. Choose an owner who is.";
const OWNER_NOT_ELIGIBLE =
  TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.ownerNotEligible];
const PARENT_CLOSED = TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.parentClosed];
const TREE_CYCLE = TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.treeCycle];
const TREE_DEPTH = TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.treeDepth];
const MILESTONE_CLOSED = TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.milestoneClosed];

export const DUE_AFTER_MILESTONE_WARNING =
  "The due date is after the milestone's due date.";
export const DUE_AFTER_DEADLINE_WARNING =
  "The due date is after the project deadline.";

function isOpenCategory(c: TaskStatusCategory): boolean {
  return OPEN_TASK_CATEGORIES.includes(c);
}

// ---------------------------------------------------------------- tree

/** Ancestors of a task, nearest first (bounded; the stored tree is acyclic). */
async function ancestorIds(tx: DbExecutor, taskId: string): Promise<string[]> {
  const r = await tx.execute<{ id: string }>(sql`
    with recursive up(id, parent, lvl) as (
      select ${task.id}, ${task.parentTaskId}, 1 from ${task} where ${task.id} = ${taskId}
      union all
      select t.id, t.parent_task_id, up.lvl + 1
        from ${task} t join up on t.id = up.parent
       where up.lvl <= ${MAX_TASK_DEPTH + 1}
    )
    select id from up where id <> ${taskId} order by lvl`);
  return r.rows.map((x) => x.id);
}

/** Height of a task's subtree (0 = no subtasks) and its descendant ids. */
async function subtreeOf(
  tx: DbExecutor,
  taskId: string,
): Promise<{ height: number; ids: Set<string> }> {
  const r = await tx.execute<{ id: string; depth: number }>(sql`
    with recursive down(id, depth) as (
      select ${task.id}, 0 from ${task} where ${task.id} = ${taskId}
      union all
      select t.id, down.depth + 1
        from ${task} t join down on t.parent_task_id = down.id
       where down.depth <= ${MAX_TASK_DEPTH + 1}
    )
    select id, depth from down`);
  return {
    height: Math.max(0, ...r.rows.map((x) => Number(x.depth))),
    ids: new Set(r.rows.map((x) => x.id).filter((id) => id !== taskId)),
  };
}

/**
 * Checks a (new) parent for a task: visible to the actor, in the same
 * project, open, no cycle, depth within the limit. Locks the parent FOR
 * SHARE (step 5). The database repeats every check under its advisory lock.
 */
async function checkParent(
  tx: Tx,
  me: Actor,
  viewGrant: Grant,
  projectId: string,
  parentId: string,
  registry: Registry,
  moving?: { taskId: string },
): Promise<void> {
  const seen = await findTaskInScope(tx, me, viewGrant, parentId, registry);
  if (!seen || seen.projectId !== projectId) {
    throw notFound("Parent task not found.");
  }
  const [parent] = await lockRelatedTasksShared(tx, projectId, [parentId]);
  if (!isOpenCategory(parent.statusCategory)) {
    throw conflict(PARENT_CLOSED, { field: "parentTaskId" });
  }
  const ancestors = await ancestorIds(tx, parentId);
  let height = 0;
  if (moving) {
    if (parentId === moving.taskId || ancestors.includes(moving.taskId)) {
      throw conflict(TREE_CYCLE, { field: "parentTaskId" });
    }
    height = (await subtreeOf(tx, moving.taskId)).height;
  }
  // The parent is at level ancestors + 1; the task one below it.
  if (ancestors.length + 1 + 1 + height > MAX_TASK_DEPTH) {
    throw conflict(TREE_DEPTH, { field: "parentTaskId" });
  }
}

async function checkMilestone(
  tx: Tx,
  projectId: string,
  milestoneId: string,
): Promise<{ dueDate: string | null }> {
  const m = await lockMilestoneShared(tx, projectId, milestoneId);
  if (!m) throw notFound("Milestone not found.");
  if (m.status !== "open") {
    throw conflict(MILESTONE_CLOSED, { field: "milestoneId" });
  }
  return { dueDate: m.dueDate };
}

function dueWarnings(
  dueDate: string | null,
  milestoneDue: string | null,
  deadline: string | null,
): string[] {
  if (!dueDate) return [];
  const out: string[] = [];
  if (milestoneDue && dueDate > milestoneDue)
    out.push(DUE_AFTER_MILESTONE_WARNING);
  if (deadline && dueDate > deadline) out.push(DUE_AFTER_DEADLINE_WARNING);
  return out;
}

async function milestoneDue(
  tx: DbExecutor,
  milestoneId: string | null,
): Promise<string | null> {
  if (!milestoneId) return null;
  const [m] = await tx
    .select({ dueDate: milestone.dueDate })
    .from(milestone)
    .where(eq(milestone.id, milestoneId));
  return m?.dueDate ?? null;
}

/**
 * Owner eligibility under lock (employee rows, then team rows, FOR SHARE).
 * Also refuses when the project owner is inactive (older projects, C3).
 */
async function assertEligibleOwner(
  tx: Tx,
  p: ProjectState,
  ownerUserId: string,
  creatorDefault: boolean,
  checkProjectOwner: boolean,
): Promise<void> {
  const { ownerActive, eligible } = await lockEligibility(tx, p, [ownerUserId]);
  if (checkProjectOwner && !ownerActive) {
    throw conflict(TASK_DB_MESSAGES.projectOwnerInactive);
  }
  if (!eligible.has(ownerUserId)) {
    throw conflict(
      creatorDefault ? CREATOR_NOT_ELIGIBLE_MESSAGE : OWNER_NOT_ELIGIBLE,
      { field: "ownerUserId" },
    );
  }
}

// ---------------------------------------------------------------- create

export async function createTask(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  taskId: string;
  code: string;
  version: number;
  warnings: string[];
}> {
  authorize(actor, "tasks.create", registry);
  const data = parseInput(createTaskSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const {
        me,
        viewGrant,
        project: p,
      } = await lockProjectForTaskChange(
        tx,
        actor,
        ["tasks.create"],
        data.projectId,
        registry,
      );
      if (data.visibility !== "internal")
        authorize(me, "tasks.manage_visibility", registry);
      if (data.clientNotes) authorize(me, CLIENT_NOTES_KEY, registry);
      const ownerUserId = data.ownerUserId ?? me.userId;
      if (ownerUserId !== me.userId && viewGrant.scope !== "all") {
        throw forbidden(OWNER_NEEDS_ALL_MESSAGE, { field: "ownerUserId" });
      }
      if (data.parentTaskId) {
        await checkParent(tx, me, viewGrant, p.id, data.parentTaskId, registry);
      }
      const status = await defaultTaskStatus(tx);
      const m = data.milestoneId
        ? await checkMilestone(tx, p.id, data.milestoneId)
        : null;
      await assertEligibleOwner(
        tx,
        p,
        ownerUserId,
        data.ownerUserId === null,
        true,
      );

      const siblings = data.parentTaskId
        ? eq(task.parentTaskId, data.parentTaskId)
        : isNull(task.parentTaskId);
      const [{ top }] = await tx
        .select({ top: max(task.sortOrder) })
        .from(task)
        .where(and(eq(task.projectId, p.id), siblings));
      const sortOrder = Math.min((top ?? 0) + 10, 100_000);

      const [row] = await tx
        .insert(task)
        .values({
          projectId: p.id,
          parentTaskId: data.parentTaskId,
          milestoneId: data.milestoneId,
          name: data.name,
          description: data.description,
          clientNotes: data.clientNotes,
          statusId: status.id,
          statusCategory: status.category,
          priority: data.priority,
          ownerUserId,
          startDate: data.startDate,
          dueDate: data.dueDate,
          visibility: data.visibility,
          sortOrder,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: task.id, code: task.code, version: task.version });

      const names = await userNames(tx, [ownerUserId]);
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.created",
        entityType: "task",
        entityId: row.id,
        after: {
          projectId: p.id,
          code: row.code,
          name: data.name,
          parentTaskId: data.parentTaskId,
          milestoneId: data.milestoneId,
          statusId: status.id,
          statusLabel: status.label,
          priority: data.priority,
          ownerUserId,
          ownerName: names.get(ownerUserId) ?? null,
          startDate: data.startDate,
          dueDate: data.dueDate,
          visibility: data.visibility,
          ...(data.description ? { descriptionChanged: true } : {}),
        },
        context: auditContext(me),
      });
      if (data.clientNotes)
        await auditClientNotes(
          tx,
          me,
          { id: row.id, projectId: p.id },
          null,
          data.clientNotes,
        );
      const warnings = dueWarnings(
        data.dueDate,
        m?.dueDate ?? null,
        await projectDeadline(tx, p.id),
      );
      return { taskId: row.id, code: row.code, version: row.version, warnings };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

// ---------------------------------------------------------------- update

export async function updateTask(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number; warnings: string[] }> {
  authorize(actor, "tasks.update", registry);
  const data = parseInput(updateTaskSchema, input);
  const keys = presentKeys(input, TASK_FIELDS);
  try {
    return await db.transaction(async (tx) => {
      const {
        me,
        viewGrant,
        target,
        project: p,
      } = await lockTaskForChange(
        tx,
        actor,
        ["tasks.update"],
        data.taskId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      const values = data as unknown as Record<TaskField, unknown>;
      const set: Record<string, unknown> = {};
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const k of keys) {
        const next = values[k] ?? null;
        // Required properties: absent or empty means unchanged.
        if (
          (k === "name" || k === "priority" || k === "visibility") &&
          next === null
        )
          continue;
        if (k === "ownerUserId" && next === null) {
          throw conflict("A task must have an owner.", {
            field: "ownerUserId",
          });
        }
        const current = (target as Record<string, unknown>)[k];
        if (next === current) continue;
        set[k] = next;
        // They have their own audit entry, below.
        if (k === "clientNotes") continue;
        if (TEXT_FIELDS.has(k)) {
          after[`${k}Changed`] = true;
        } else {
          before[k] = current;
          after[k] = next;
        }
      }
      if (Object.keys(set).length === 0) {
        return { changed: false, version: target.version, warnings: [] };
      }
      // Forms may send the current value; only a change needs the permission.
      if (Object.hasOwn(set, "visibility"))
        authorize(me, "tasks.manage_visibility", registry);
      if (Object.hasOwn(set, "clientNotes"))
        authorize(me, CLIENT_NOTES_KEY, registry);

      const start = (
        Object.hasOwn(set, "startDate") ? set.startDate : target.startDate
      ) as string | null;
      const due = (
        Object.hasOwn(set, "dueDate") ? set.dueDate : target.dueDate
      ) as string | null;
      if (start && due && due < start) {
        throw validation("The due date cannot be before the start date.", {
          issues: [
            {
              path: "dueDate",
              message: "The due date cannot be before the start date.",
            },
          ],
        });
      }

      // Step 5: the new parent (related task) FOR SHARE.
      if (Object.hasOwn(set, "parentTaskId") && set.parentTaskId !== null) {
        await checkParent(
          tx,
          me,
          viewGrant,
          p.id,
          set.parentTaskId as string,
          registry,
          { taskId: target.id },
        );
      }
      // Step 6: milestone, then employees.
      if (Object.hasOwn(set, "milestoneId") && set.milestoneId !== null) {
        await checkMilestone(tx, p.id, set.milestoneId as string);
      }
      if (Object.hasOwn(set, "ownerUserId")) {
        if (viewGrant.scope !== "all") {
          throw forbidden(OWNER_NEEDS_ALL_MESSAGE, { field: "ownerUserId" });
        }
        if (!isOpenCategory(target.statusCategory)) {
          throw conflict(CLOSED_TASK_OWNER_MESSAGE, { field: "ownerUserId" });
        }
        await assertEligibleOwner(
          tx,
          p,
          set.ownerUserId as string,
          false,
          false,
        );
        const names = await userNames(tx, [
          target.ownerUserId,
          set.ownerUserId as string,
        ]);
        before.ownerName = names.get(target.ownerUserId) ?? null;
        after.ownerName = names.get(set.ownerUserId as string) ?? null;
      }

      const version = target.version + 1;
      await tx
        .update(task)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(task.id, target.id));

      if (Object.hasOwn(set, "clientNotes"))
        await auditClientNotes(
          tx,
          me,
          target,
          target.clientNotes,
          set.clientNotes as string | null,
        );
      const changedKeys = Object.keys(set).filter((k) => k !== "clientNotes");
      const only = (k: string) =>
        changedKeys.length === 1 && changedKeys[0] === k;
      if (changedKeys.length > 0)
        await writeAudit(tx, {
          actorUserId: me.userId,
          actorType: "employee",
          action: only("ownerUserId")
            ? "task.owner_changed"
            : only("parentTaskId")
              ? "task.moved"
              : only("visibility")
                ? "task.visibility_changed"
                : "task.updated",
          entityType: "task",
          entityId: target.id,
          before,
          after,
          context: auditContext(me),
        });

      const warnings =
        Object.hasOwn(set, "dueDate") || Object.hasOwn(set, "milestoneId")
          ? dueWarnings(
              due,
              await milestoneDue(
                tx,
                (Object.hasOwn(set, "milestoneId")
                  ? set.milestoneId
                  : target.milestoneId) as string | null,
              ),
              await projectDeadline(tx, p.id),
            )
          : [];
      return { changed: true, version, warnings };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

// ---------------------------------------------------------------- read

export interface TaskStatusRef {
  id: string;
  label: string;
  category: TaskStatusCategory;
  color: string;
  active: boolean;
}

export interface TaskRef {
  id: string;
  code: string;
  name: string;
}

export interface TaskAssigneeView {
  assignmentId: string;
  userId: string;
  name: string;
  active: boolean;
  assignedAt: Date;
}

export interface SubtaskView extends TaskRef {
  status: TaskStatusRef;
  ownerName: string | null;
  dueDate: string | null;
  version: number;
}

export interface TaskDetail {
  id: string;
  code: string;
  name: string;
  description: string | null;
  /** Read by clients while the task is client-visible. */
  clientNotes: string | null;
  project: {
    id: string;
    code: string;
    name: string;
    archived: boolean;
    closed: boolean;
    /** Older projects only (C3): no task can be created or reopened. */
    ownerInactive: boolean;
  };
  /** Null when the viewer cannot see this client (clients.view scope). */
  client: { id: string; code: string; name: string } | null;
  /** Known to every viewer, like on the project: it makes the task read-only. */
  clientArchived: boolean;
  /** The parent when the viewer can see it. */
  parent: TaskRef | null;
  /** True when the task has a parent the viewer cannot see. */
  parentHidden: boolean;
  /** Nesting level: a top-level task is level 1 (C1). */
  level: number;
  milestone: {
    id: string;
    name: string;
    status: string;
    dueDate: string | null;
  } | null;
  status: TaskStatusRef;
  priority: ProjectPriority;
  owner: { userId: string; name: string; active: boolean };
  startDate: string | null;
  dueDate: string | null;
  overdue: boolean;
  dueSoon: boolean;
  warnings: string[];
  completedAt: Date | null;
  cancelledAt: Date | null;
  visibility: RecordVisibility;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  /** Direct subtasks the viewer can see. */
  subtasks: SubtaskView[];
  /** Current assignees (id and name only). */
  assignees: TaskAssigneeView[];
  today: string;
  allowed: {
    update: boolean;
    changeOwner: boolean;
    assign: boolean;
    changeStatus: boolean;
    cancel: boolean;
    manageDependencies: boolean;
    createSubtask: boolean;
    viewActivity: boolean;
    /** Also in a completed or cancelled project (not an archived one). */
    manageVisibility: boolean;
    manageClientNotes: boolean;
  };
}

/** SQL: true when the project's client is visible to the actor. */
function clientVisibleExpr(actor: Actor, registry: Registry): SQL {
  const cond = visibleClientCondition(actor, registry);
  return cond === undefined ? sql`true` : sql`(${cond})`;
}

function overdueOf(
  due: string | null,
  category: TaskStatusCategory,
  projectCategory: TaskStatusCategory,
  projectArchived: boolean,
  today: string,
): boolean {
  return (
    due !== null &&
    due < today &&
    isOpenCategory(category) &&
    isOpenCategory(projectCategory) &&
    !projectArchived
  );
}

function dueSoonOf(
  due: string | null,
  category: TaskStatusCategory,
  today: string,
): boolean {
  return (
    due !== null &&
    isOpenCategory(category) &&
    due >= today &&
    due <= addDays(today, 7)
  );
}

export async function getTask(
  actor: Actor,
  taskId: string,
  registry: Registry = appRegistry,
): Promise<TaskDetail> {
  const viewGrant = authorize(actor, "tasks.view", registry);
  const id = parseInput(taskIdSchema, taskId);
  const scope = scopeWhere(actor, viewGrant, registry);
  const [row] = await db
    .select({
      t: {
        id: task.id,
        code: task.code,
        name: task.name,
        description: task.description,
        clientNotes: task.clientNotes,
        projectId: task.projectId,
        parentTaskId: task.parentTaskId,
        milestoneId: task.milestoneId,
        statusId: task.statusId,
        statusCategory: task.statusCategory,
        priority: task.priority,
        ownerUserId: task.ownerUserId,
        startDate: task.startDate,
        dueDate: task.dueDate,
        completedAt: task.completedAt,
        cancelledAt: task.cancelledAt,
        visibility: task.visibility,
        version: task.version,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      },
      projectCode: project.code,
      projectName: project.name,
      projectCategory: project.statusCategory,
      projectArchivedAt: project.archivedAt,
      projectOwnerUserId: project.ownerUserId,
      projectDeadline: project.deadline,
      clientId: client.id,
      clientCode: client.code,
      clientName: client.name,
      clientArchivedAt: client.archivedAt,
      clientVisible: sql<boolean>`${clientVisibleExpr(actor, registry)}`,
      statusLabel: taskStatus.label,
      statusColor: taskStatus.color,
      statusActive: taskStatus.isActive,
      ownerName: ownerUser.name,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(client, eq(client.id, project.clientId))
    .innerJoin(taskStatus, eq(taskStatus.id, task.statusId))
    .leftJoin(ownerUser, eq(ownerUser.id, task.ownerUserId))
    .where(and(eq(task.id, id), scope))
    .limit(1);
  if (!row) throw notFound("Task not found.");
  const t = row.t;
  const today = companyToday();

  const subOwner = alias(user, "subtask_owner_user");
  const [parentRows, ancestors, subtasks, assignees, ms, activeIds] =
    await Promise.all([
      t.parentTaskId
        ? db
            .select({ id: task.id, code: task.code, name: task.name })
            .from(task)
            .where(and(eq(task.id, t.parentTaskId), scope))
        : Promise.resolve([]),
      ancestorIds(db, t.id),
      db
        .select({
          id: task.id,
          code: task.code,
          name: task.name,
          statusId: task.statusId,
          statusCategory: task.statusCategory,
          statusLabel: taskStatus.label,
          statusColor: taskStatus.color,
          statusActive: taskStatus.isActive,
          ownerName: subOwner.name,
          dueDate: task.dueDate,
          version: task.version,
        })
        .from(task)
        .innerJoin(taskStatus, eq(taskStatus.id, task.statusId))
        .leftJoin(subOwner, eq(subOwner.id, task.ownerUserId))
        .where(and(eq(task.parentTaskId, t.id), scope))
        .orderBy(asc(task.sortOrder), asc(task.createdAt)),
      db
        .select({
          assignmentId: taskAssignment.id,
          userId: taskAssignment.userId,
          name: user.name,
          status: employee.status,
          assignedAt: taskAssignment.assignedAt,
        })
        .from(taskAssignment)
        .innerJoin(user, eq(user.id, taskAssignment.userId))
        .innerJoin(employee, eq(employee.userId, taskAssignment.userId))
        .where(
          and(
            eq(taskAssignment.taskId, t.id),
            isNull(taskAssignment.removedAt),
          ),
        )
        .orderBy(asc(user.name)),
      t.milestoneId
        ? db
            .select({
              id: milestone.id,
              name: milestone.name,
              status: milestone.status,
              dueDate: milestone.dueDate,
            })
            .from(milestone)
            .where(eq(milestone.id, t.milestoneId))
        : Promise.resolve([]),
      db
        .select({ userId: employee.userId })
        .from(employee)
        .where(
          and(
            inArray(employee.userId, [t.ownerUserId, row.projectOwnerUserId]),
            eq(employee.status, "active"),
          ),
        ),
    ]);
  const active = new Set(activeIds.map((r) => r.userId));
  const projectArchived = row.projectArchivedAt !== null;
  const clientArchived = row.clientArchivedAt !== null;
  const projectClosed = !isOpenCategory(row.projectCategory);
  const writable = !projectArchived && !clientArchived && !projectClosed;
  const taskOpen = isOpenCategory(t.statusCategory);
  const level = ancestors.length + 1;
  const ownerInactive = !active.has(row.projectOwnerUserId);
  const may = (key: string) => writable && can(actor, key, registry);
  const milestoneRef = ms[0] ?? null;

  return {
    id: t.id,
    code: t.code,
    name: t.name,
    description: t.description,
    clientNotes: t.clientNotes,
    project: {
      id: t.projectId,
      code: row.projectCode,
      name: row.projectName,
      archived: projectArchived,
      closed: projectClosed,
      ownerInactive,
    },
    client: row.clientVisible
      ? { id: row.clientId, code: row.clientCode, name: row.clientName }
      : null,
    clientArchived,
    parent: parentRows[0] ?? null,
    parentHidden: t.parentTaskId !== null && parentRows.length === 0,
    level,
    milestone: milestoneRef,
    status: {
      id: t.statusId,
      label: row.statusLabel,
      category: t.statusCategory,
      color: row.statusColor,
      active: row.statusActive,
    },
    priority: t.priority,
    owner: {
      userId: t.ownerUserId,
      name: row.ownerName ?? "",
      active: active.has(t.ownerUserId),
    },
    startDate: t.startDate,
    dueDate: t.dueDate,
    overdue: overdueOf(
      t.dueDate,
      t.statusCategory,
      row.projectCategory,
      projectArchived,
      today,
    ),
    dueSoon: dueSoonOf(t.dueDate, t.statusCategory, today),
    warnings: dueWarnings(
      t.dueDate,
      milestoneRef?.dueDate ?? null,
      row.projectDeadline,
    ),
    completedAt: t.completedAt,
    cancelledAt: t.cancelledAt,
    visibility: t.visibility,
    version: t.version,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    subtasks: subtasks.map((s) => ({
      id: s.id,
      code: s.code,
      name: s.name,
      status: {
        id: s.statusId,
        label: s.statusLabel,
        category: s.statusCategory,
        color: s.statusColor,
        active: s.statusActive,
      },
      ownerName: s.ownerName,
      dueDate: s.dueDate,
      version: s.version,
    })),
    assignees: assignees.map((a) => ({
      assignmentId: a.assignmentId,
      userId: a.userId,
      name: a.name,
      active: a.status === "active",
      assignedAt: a.assignedAt,
    })),
    today,
    allowed: {
      update: may("tasks.update"),
      changeOwner: may("tasks.update") && viewGrant.scope === "all" && taskOpen,
      assign: may("tasks.assign") && taskOpen,
      changeStatus: may("tasks.change_status"),
      cancel: may("tasks.cancel") && taskOpen,
      manageDependencies: may("tasks.manage_dependencies"),
      createSubtask:
        may("tasks.create") &&
        taskOpen &&
        !ownerInactive &&
        level < MAX_TASK_DEPTH,
      viewActivity: can(actor, "tasks.view_activity", registry),
      manageVisibility:
        !projectArchived &&
        !clientArchived &&
        can(actor, "tasks.manage_visibility", registry),
      manageClientNotes: may(CLIENT_NOTES_KEY),
    },
  };
}

// ---------------------------------------------------------------- list

export interface TaskRow {
  id: string;
  code: string;
  name: string;
  project: { id: string; code: string; name: string };
  /** Null when the viewer cannot see this client. */
  client: { id: string; code: string; name: string } | null;
  parentTaskId: string | null;
  milestone: { id: string; name: string } | null;
  status: TaskStatusRef;
  priority: ProjectPriority;
  ownerName: string | null;
  startDate: string | null;
  dueDate: string | null;
  overdue: boolean;
  dueSoon: boolean;
  /** The task's project is archived. */
  archived: boolean;
  version: number;
  updatedAt: Date;
}

function escapeLike(s: string) {
  return `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
}

type ListFilters = ReturnType<typeof listTasksSchema.parse>;

/**
 * Conditions of the task list: record scope (project scope included),
 * archive filter and every user filter. Client-based search applies only to
 * clients the viewer can see, so results and totals reveal nothing about
 * hidden clients. Descriptions are never searched.
 */
function listConditions(
  actor: Actor,
  grant: Grant,
  f: ListFilters,
  registry: Registry,
  today: string,
): SQL | undefined {
  const conds: (SQL | undefined)[] = [scopeWhere(actor, grant, registry)];
  switch (f.archive) {
    case "current":
      conds.push(isNull(project.archivedAt));
      break;
    case "archived":
      conds.push(isNotNull(project.archivedAt));
      break;
    case "all":
      break;
  }
  if (f.projectId) conds.push(eq(task.projectId, f.projectId));
  if (f.statusId) conds.push(eq(task.statusId, f.statusId));
  if (f.category) conds.push(eq(task.statusCategory, f.category));
  if (f.priority) conds.push(eq(task.priority, f.priority));
  if (f.ownerUserId) conds.push(eq(task.ownerUserId, f.ownerUserId));
  if (f.milestoneId) conds.push(eq(task.milestoneId, f.milestoneId));
  if (f.parentTaskId) conds.push(eq(task.parentTaskId, f.parentTaskId));
  if (f.level === "top") conds.push(isNull(task.parentTaskId));
  if (f.mine) {
    // My tasks (T11): owned by me or currently assigned to me; the record
    // scope above still applies.
    conds.push(
      or(
        eq(task.ownerUserId, actor.userId),
        exists(
          db
            .select({ one: sql`1` })
            .from(taskAssignment)
            .where(
              and(
                eq(taskAssignment.taskId, task.id),
                eq(taskAssignment.userId, actor.userId),
                isNull(taskAssignment.removedAt),
              ),
            ),
        ),
      ),
    );
  }
  if (f.assigneeUserId) {
    conds.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(taskAssignment)
          .where(
            and(
              eq(taskAssignment.taskId, task.id),
              eq(taskAssignment.userId, f.assigneeUserId),
              isNull(taskAssignment.removedAt),
            ),
          ),
      ),
    );
  }
  const openTask = inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]);
  switch (f.due) {
    case "overdue":
      conds.push(
        lt(task.dueDate, today),
        openTask,
        inArray(project.statusCategory, [...OPEN_TASK_CATEGORIES]),
        isNull(project.archivedAt),
      );
      break;
    case "soon":
      conds.push(
        sql`${task.dueDate} between ${today} and ${addDays(today, 7)}`,
        openTask,
      );
      break;
    case "none":
      conds.push(isNull(task.dueDate));
      break;
  }
  if (f.search) {
    const term = escapeLike(f.search);
    conds.push(
      or(
        ilike(task.name, term),
        ilike(task.code, term),
        ilike(project.name, term),
        ilike(project.code, term),
        and(
          clientVisibleExpr(actor, registry),
          or(ilike(client.name, term), ilike(client.code, term)),
        ),
      ),
    );
  }
  return and(...conds.filter((c): c is SQL => c !== undefined));
}

const priorityRank = sql`case ${task.priority} ${sql.raw(
  Object.entries(PRIORITY_RANK)
    .map(([k, v]) => `when '${k}' then ${v}`)
    .join(" "),
)} end`;

/**
 * Task rows for the list and the board: the caller passes the full
 * condition (scope included), ordering and page.
 */
async function fetchTaskRows(
  actor: Actor,
  registry: Registry,
  where: SQL | undefined,
  order: SQL[],
  limit: number,
  offset: number,
  today: string,
): Promise<TaskRow[]> {
  const raw = await db
    .select({
      id: task.id,
      code: task.code,
      name: task.name,
      projectId: task.projectId,
      projectCode: project.code,
      projectName: project.name,
      projectCategory: project.statusCategory,
      projectArchivedAt: project.archivedAt,
      clientId: client.id,
      clientCode: client.code,
      clientName: client.name,
      clientVisible: sql<boolean>`${clientVisibleExpr(actor, registry)}`,
      parentTaskId: task.parentTaskId,
      milestoneId: task.milestoneId,
      milestoneName: milestone.name,
      statusId: task.statusId,
      statusCategory: task.statusCategory,
      statusLabel: taskStatus.label,
      statusColor: taskStatus.color,
      statusActive: taskStatus.isActive,
      priority: task.priority,
      ownerName: ownerUser.name,
      startDate: task.startDate,
      dueDate: task.dueDate,
      version: task.version,
      updatedAt: task.updatedAt,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(client, eq(client.id, project.clientId))
    .innerJoin(taskStatus, eq(taskStatus.id, task.statusId))
    .leftJoin(milestone, eq(milestone.id, task.milestoneId))
    .leftJoin(ownerUser, eq(ownerUser.id, task.ownerUserId))
    .where(where)
    .orderBy(...order, asc(task.id))
    .limit(limit)
    .offset(offset);

  return raw.map((r) => {
    const archived = r.projectArchivedAt !== null;
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      project: { id: r.projectId, code: r.projectCode, name: r.projectName },
      client: r.clientVisible
        ? { id: r.clientId, code: r.clientCode, name: r.clientName }
        : null,
      parentTaskId: r.parentTaskId,
      milestone:
        r.milestoneId && r.milestoneName
          ? { id: r.milestoneId, name: r.milestoneName }
          : null,
      status: {
        id: r.statusId,
        label: r.statusLabel,
        category: r.statusCategory,
        color: r.statusColor,
        active: r.statusActive,
      },
      priority: r.priority,
      ownerName: r.ownerName,
      startDate: r.startDate,
      dueDate: r.dueDate,
      overdue: overdueOf(
        r.dueDate,
        r.statusCategory,
        r.projectCategory,
        archived,
        today,
      ),
      dueSoon: dueSoonOf(r.dueDate, r.statusCategory, today),
      archived,
      version: r.version,
      updatedAt: r.updatedAt,
    };
  });
}

export async function listTasks(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  rows: TaskRow[];
  total: number;
  page: number;
  pageSize: number;
  scope: Grant["scope"];
}> {
  const grant = authorize(actor, "tasks.view", registry);
  const f = parseInput(listTasksSchema, input);
  const today = companyToday();
  const where = listConditions(actor, grant, f, registry, today);

  const [{ total }] = await db
    .select({ total: count() })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(client, eq(client.id, project.clientId))
    .where(where);

  const dir = f.dir === "desc" ? desc : asc;
  const nulls = sql.raw(
    f.dir === "desc" ? "desc nulls last" : "asc nulls last",
  );
  const order: SQL[] = {
    updatedAt: [dir(task.updatedAt)],
    createdAt: [dir(task.createdAt)],
    // TSK-100000 sorts after TSK-99999.
    code: [dir(sql`length(${task.code})`), dir(task.code)],
    name: [dir(sql`lower(${task.name})`)],
    dueDate: [sql`${task.dueDate} ${nulls}`],
    priority: [dir(priorityRank)],
    status: [dir(taskStatus.sortOrder)],
  }[f.sort];

  const rows = await fetchTaskRows(
    actor,
    registry,
    where,
    order,
    TASK_PAGE_SIZE,
    (f.page - 1) * TASK_PAGE_SIZE,
    today,
  );

  return {
    rows,
    total: Number(total),
    page: f.page,
    pageSize: TASK_PAGE_SIZE,
    scope: grant.scope,
  };
}

// ---------------------------------------------------------------- board

export interface TaskBoardColumn {
  status: TaskStatusRef & { sortOrder: number };
  cards: TaskRow[];
  /** Tasks in this column (matching the filters, inside the scope). */
  total: number;
}

export interface TaskBoard {
  columns: TaskBoardColumn[];
  /** The viewer may move cards (tasks.change_status). */
  canMove: boolean;
  canCancel: boolean;
}

/**
 * The Kanban board (T11): one column per active task status, plus inactive
 * statuses that still hold visible tasks. The list filters apply (except
 * paging, sorting and level); tasks of archived projects are not shown.
 * Open columns show up to 100 cards, closed columns the 30 most recently
 * updated. Moves go through changeTaskStatus, as everywhere else.
 */
export async function getTaskBoard(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<TaskBoard> {
  const grant = authorize(actor, "tasks.view", registry);
  const b = parseInput(taskBoardSchema, input);
  const f: ListFilters = {
    ...b,
    archive: "current",
    level: "all",
    sort: "updatedAt",
    dir: "desc",
    page: 1,
  };
  const today = companyToday();
  const where = listConditions(actor, grant, f, registry, today);
  const counts = await db
    .select({ statusId: task.statusId, n: count() })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(client, eq(client.id, project.clientId))
    .where(where)
    .groupBy(task.statusId);
  const totals = new Map(counts.map((c) => [c.statusId, Number(c.n)]));
  const statuses = await db
    .select({
      id: taskStatus.id,
      label: taskStatus.label,
      category: taskStatus.category,
      color: taskStatus.color,
      active: taskStatus.isActive,
      sortOrder: taskStatus.sortOrder,
    })
    .from(taskStatus)
    .orderBy(asc(taskStatus.sortOrder), asc(taskStatus.label));
  const columns: TaskBoardColumn[] = [];
  for (const st of statuses) {
    const total = totals.get(st.id) ?? 0;
    if (!st.active && total === 0) continue;
    const open = (OPEN_TASK_CATEGORIES as readonly string[]).includes(
      st.category,
    );
    const cards =
      total === 0
        ? []
        : await fetchTaskRows(
            actor,
            registry,
            and(where, eq(task.statusId, st.id)),
            open
              ? [sql`${task.dueDate} asc nulls last`, desc(task.updatedAt)]
              : [desc(task.updatedAt)],
            open ? TASK_BOARD_OPEN_LIMIT : TASK_BOARD_CLOSED_LIMIT,
            0,
            today,
          );
    columns.push({ status: st, cards, total });
  }
  return {
    columns,
    canMove: can(actor, "tasks.change_status", registry),
    canCancel: can(actor, "tasks.cancel", registry),
  };
}

// ---------------------------------------------------------------- project tab

export const PROJECT_TASK_TREE_LIMIT = 1000;

/**
 * Tasks of one visible project for the project's Tasks tab (tree and list):
 * only tasks the viewer can see, in sort order, at most 1000. A task whose
 * parent is hidden is shown at the top level by the client.
 */
export async function projectTasks(
  actor: Actor,
  projectId: string,
  registry: Registry = appRegistry,
): Promise<{ rows: TaskRow[]; truncated: boolean; canCreate: boolean }> {
  const grant = authorize(actor, "tasks.view", registry);
  const id = parseInput(projectIdSchema, projectId);
  const p = await findVisibleProject(db, actor, id, registry);
  if (!p) throw notFound("Project not found.");
  const today = companyToday();
  const rows = await fetchTaskRows(
    actor,
    registry,
    and(eq(task.projectId, id), scopeWhere(actor, grant, registry)),
    [asc(task.sortOrder), asc(task.createdAt)],
    PROJECT_TASK_TREE_LIMIT + 1,
    0,
    today,
  );
  const writable =
    p.archivedAt === null &&
    (p.statusCategory === "open" || p.statusCategory === "on_hold");
  return {
    rows: rows.slice(0, PROJECT_TASK_TREE_LIMIT),
    truncated: rows.length > PROJECT_TASK_TREE_LIMIT,
    canCreate: writable && can(actor, "tasks.create", registry),
  };
}

export type { TaskRecord };
