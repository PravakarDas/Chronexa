// Task comments (T13, approved 2026-12-17). Internal only, Markdown text.
//
// - Reading: tasks.view and the task in scope (project scope included).
//   Removed comments are listed as "removed" without their text.
// - Adding: tasks.comment on a visible task. Closed (completed or cancelled)
//   tasks can still be commented while their project is open or on hold;
//   completed, cancelled and archived projects, and projects of archived
//   clients, are read-only.
// - Editing: the author only, within 15 minutes of posting
//   (COMMENT_EDIT_WINDOW_MINUTES; the database enforces it with its own
//   clock), never once removed.
// - Removing: soft only (removed_at / removed_by), never deleted. The author
//   (tasks.comment), or a moderator holding tasks.update and tasks.view at
//   the All scope.
// - Audit: entity task, actions task.comment_added / _edited / _removed,
//   recording only the comment id: the text is never written.
//
// Lock order: actor → client FOR SHARE → project FOR SHARE → task FOR SHARE
// → comment FOR UPDATE. The database guard (migration 0011) re-checks the
// client and project and refuses deletes, identity changes, edits outside
// the window and changes to removed comments.
import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { user } from "@/db/schema";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize, can, grantOf } from "@/server/core/authz/authorize";
import { conflict, forbidden, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import {
  COMMENT_EDIT_WINDOW_MINUTES,
  TASK_COMMENT_DB_MESSAGES,
} from "./constants";
import { TASK_COMMENT_GUARD_MESSAGES } from "./errors";
import {
  findTaskInScope,
  lockProjectForTasks,
  rethrowTaskError,
} from "./repository";
import { taskComment } from "./schema";
import {
  addCommentSchema,
  editCommentSchema,
  removeCommentSchema,
  taskIdSchema,
} from "./validation";

export const COMMENT_NOT_FOUND = "Comment not found.";
export const STALE_COMMENT_MESSAGE =
  "This comment was changed by someone else. Reload and try again.";
export const COMMENT_REMOVED_MESSAGE =
  TASK_COMMENT_GUARD_MESSAGES[TASK_COMMENT_DB_MESSAGES.commentRemoved];
export const COMMENT_WINDOW_MESSAGE =
  TASK_COMMENT_GUARD_MESSAGES[TASK_COMMENT_DB_MESSAGES.commentWindow];
export const NOT_AUTHOR_MESSAGE = "Only the author can edit a comment.";
export const REMOVE_NOT_ALLOWED_MESSAGE =
  "Only the author or a task moderator can remove this comment.";

const EDIT_WINDOW_MS = COMMENT_EDIT_WINDOW_MINUTES * 60_000;

/** Moderators: tasks.update, and tasks.view at the All scope. */
export function canModerateComments(
  actor: Actor,
  registry: Registry = appRegistry,
): boolean {
  return (
    can(actor, "tasks.update", registry) &&
    grantOf(actor, "tasks.view", registry)?.scope === "all"
  );
}

/** Whether a comment posted at `createdAt` can still be edited at `now`. */
export function withinEditWindow(createdAt: Date, now: Date): boolean {
  return now.getTime() - createdAt.getTime() <= EDIT_WINDOW_MS;
}

/**
 * The shared start of a comment write: the actor under lock, `keys` and
 * tasks.view, the task in scope, its client and project FOR SHARE (refusing
 * read-only projects), then the task FOR SHARE re-read inside the scope.
 */
async function lockTaskForComment(
  tx: DbExecutor,
  actor: Actor,
  keys: readonly string[],
  taskId: string,
  registry: Registry,
  missing = "Task not found.",
) {
  const me = await lockActor(tx, actor, registry);
  for (const k of keys) authorize(me, k, registry);
  const viewGrant = authorize(me, "tasks.view", registry);
  const seen = await findTaskInScope(tx, me, viewGrant, taskId, registry);
  if (!seen) throw notFound(missing);
  await lockProjectForTasks(tx, me, seen.projectId, registry);
  const t = await findTaskInScope(tx, me, viewGrant, taskId, registry, "share");
  if (!t) throw notFound(missing);
  return { me, task: t };
}

/**
 * The comment's task id, before any scope check: the caller then checks the
 * task's scope and reports a missing or out-of-scope task with the same
 * COMMENT_NOT_FOUND message as a missing comment.
 */
async function taskOfComment(commentId: string): Promise<string> {
  const [c] = await db
    .select({ taskId: taskComment.taskId })
    .from(taskComment)
    .where(eq(taskComment.id, commentId));
  if (!c) throw notFound(COMMENT_NOT_FOUND);
  return c.taskId;
}

async function lockComment(tx: DbExecutor, commentId: string, taskId: string) {
  const [c] = await tx
    .select()
    .from(taskComment)
    .where(and(eq(taskComment.id, commentId), eq(taskComment.taskId, taskId)))
    .for("update");
  if (!c) throw notFound(COMMENT_NOT_FOUND);
  return c;
}

export async function addComment(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ commentId: string }> {
  authorize(actor, "tasks.comment", registry);
  const data = parseInput(addCommentSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, task: t } = await lockTaskForComment(
        tx,
        actor,
        ["tasks.comment"],
        data.taskId,
        registry,
      );
      const [row] = await tx
        .insert(taskComment)
        .values({
          taskId: t.id,
          projectId: t.projectId,
          authorUserId: me.userId,
          body: data.body,
        })
        .returning({ id: taskComment.id });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.comment_added",
        entityType: "task",
        entityId: t.id,
        after: { commentId: row.id },
        context: auditContext(me),
      });
      return { commentId: row.id };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function editComment(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "tasks.comment", registry);
  const data = parseInput(editCommentSchema, input);
  const taskId = await taskOfComment(data.commentId);
  try {
    return await db.transaction(async (tx) => {
      const { me } = await lockTaskForComment(
        tx,
        actor,
        ["tasks.comment"],
        taskId,
        registry,
        COMMENT_NOT_FOUND,
      );
      const c = await lockComment(tx, data.commentId, taskId);
      if (c.removedAt) throw conflict(COMMENT_REMOVED_MESSAGE);
      if (c.authorUserId !== me.userId) throw forbidden(NOT_AUTHOR_MESSAGE);
      if (c.version !== data.expectedVersion) {
        throw conflict(STALE_COMMENT_MESSAGE);
      }
      if (!withinEditWindow(c.createdAt, new Date())) {
        throw conflict(COMMENT_WINDOW_MESSAGE);
      }
      if (c.body === data.body) return { version: c.version };
      const [row] = await tx
        .update(taskComment)
        .set({
          body: data.body,
          editedAt: sql`now()`,
          version: c.version + 1,
        })
        .where(eq(taskComment.id, c.id))
        .returning({ version: taskComment.version });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.comment_edited",
        entityType: "task",
        entityId: taskId,
        after: { commentId: c.id, bodyChanged: true },
        context: auditContext(me),
      });
      return { version: row.version };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function removeComment(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ removed: true }> {
  // Authors need tasks.comment; moderators tasks.update. Either is checked
  // again under lock once the comment's author is known.
  if (!can(actor, "tasks.comment", registry)) {
    authorize(actor, "tasks.update", registry);
  }
  const data = parseInput(removeCommentSchema, input);
  const taskId = await taskOfComment(data.commentId);
  try {
    return await db.transaction(async (tx) => {
      const { me } = await lockTaskForComment(
        tx,
        actor,
        [],
        taskId,
        registry,
        COMMENT_NOT_FOUND,
      );
      const c = await lockComment(tx, data.commentId, taskId);
      if (c.removedAt) throw conflict(COMMENT_REMOVED_MESSAGE);
      const own =
        c.authorUserId === me.userId && can(me, "tasks.comment", registry);
      if (!own && !canModerateComments(me, registry)) {
        throw forbidden(REMOVE_NOT_ALLOWED_MESSAGE);
      }
      if (c.version !== data.expectedVersion) {
        throw conflict(STALE_COMMENT_MESSAGE);
      }
      await tx
        .update(taskComment)
        .set({
          removedAt: sql`now()`,
          removedBy: me.userId,
          version: c.version + 1,
        })
        .where(eq(taskComment.id, c.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.comment_removed",
        entityType: "task",
        entityId: taskId,
        before: { commentId: c.id },
        after: { commentId: c.id, removed: true, byAuthor: own },
        context: auditContext(me),
      });
      return { removed: true as const };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

// ---------------------------------------------------------------- read

export interface TaskCommentView {
  id: string;
  authorUserId: string;
  authorName: string;
  /** Null once removed: removed text is never returned. */
  body: string | null;
  createdAt: Date;
  editedAt: Date | null;
  removed: boolean;
  version: number;
  canEdit: boolean;
  canRemove: boolean;
}

export interface TaskComments {
  comments: TaskCommentView[];
  canAdd: boolean;
}

/** Comments of a visible task, oldest first (at most 500). */
export async function listTaskComments(
  actor: Actor,
  taskId: string,
  registry: Registry = appRegistry,
): Promise<TaskComments> {
  const viewGrant = authorize(actor, "tasks.view", registry);
  const id = parseInput(taskIdSchema, taskId);
  const t = await findTaskInScope(db, actor, viewGrant, id, registry);
  if (!t) throw notFound("Task not found.");
  const state = await db.execute<{ writable: boolean }>(sql`
    select (p.archived_at is null and c.archived_at is null
            and p.status_category in ('open', 'on_hold')) as writable
      from project p join client c on c.id = p.client_id
     where p.id = ${t.projectId}`);
  const writable = !!state.rows[0]?.writable;
  const rows = await db
    .select({
      c: taskComment,
      authorName: user.name,
    })
    .from(taskComment)
    .innerJoin(user, eq(user.id, taskComment.authorUserId))
    .where(eq(taskComment.taskId, id))
    .orderBy(asc(taskComment.createdAt), asc(taskComment.id))
    .limit(500);
  const now = new Date();
  const commenter = can(actor, "tasks.comment", registry);
  const moderator = canModerateComments(actor, registry);
  return {
    canAdd: writable && commenter,
    comments: rows.map(({ c, authorName }) => {
      const removed = c.removedAt !== null;
      const own = c.authorUserId === actor.userId;
      return {
        id: c.id,
        authorUserId: c.authorUserId,
        authorName,
        body: removed ? null : c.body,
        createdAt: c.createdAt,
        editedAt: c.editedAt,
        removed,
        version: c.version,
        canEdit:
          writable &&
          !removed &&
          own &&
          commenter &&
          withinEditWindow(c.createdAt, now),
        canRemove: writable && !removed && ((own && commenter) || moderator),
      };
    }),
  };
}
