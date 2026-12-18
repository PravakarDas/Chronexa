// Task comments (T13): tasks.comment, scope (missing and out of scope are
// the same not-found), the 15-minute edit window (service and database),
// soft removal by the author or a moderator (tasks.update + tasks.view at
// All), removed text never returned, read-only projects and clients, audit
// without text, the database guards of migration 0011 and the runtime
// privileges. Synthetic data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  COMMENT_NOT_FOUND,
  COMMENT_REMOVED_MESSAGE,
  COMMENT_WINDOW_MESSAGE,
  addComment,
  editComment,
  listTaskComments,
  removeComment,
} from "@/server/modules/tasks/comment-service";
import { TASK_COMMENT_DB_MESSAGES } from "@/server/modules/tasks/constants";
import { TASK_COMMENT_GUARD_MESSAGES } from "@/server/modules/tasks/errors";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { PROJECT_ACTIONS } from "../../projects/tests/helpers";
import {
  archiveProject,
  cancelTask,
  completeProject,
  completeTask,
  insertTask,
  tx,
} from "./helpers";
import {
  EVERYTHING,
  TASKS_ALL,
  auditOf,
  blob,
  employeeWith,
  makeProject,
  onTeam,
  tasksAt,
} from "./service-helpers";

const MIGRATION = readFileSync(
  join(process.cwd(), "db/migrations/0011_task_comments.sql"),
  "utf8",
);
const COMMENT = ["tasks.comment", null] as const;
const COMMENTER = [...PROJECT_ACTIONS, ["tasks.view", "all"] as const, COMMENT];

/**
 * The project owner of these tests. TASKS_ALL (and so EVERYTHING) holds the
 * T3 task actions only; tasks.comment is never implied and is granted
 * explicitly here, like any role must grant it in Administration → Roles.
 */
async function commentWorld() {
  const boss = await employeeWith([...EVERYTHING, COMMENT], "Comment Boss");
  const { projectId, clientId } = await makeProject(boss.actor);
  return { boss, projectId, clientId };
}

let w: Awaited<ReturnType<typeof commentWorld>>;
let taskId: string;

async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; message: string };
    return { code: err.code, message: err.message };
  }
  throw new Error("Expected a refusal");
}

/** Inserts a comment posted `minutes` ago (plain SQL; past dates are allowed). */
async function oldComment(
  authorId: string,
  minutes: number,
  body = "Synthetic old comment",
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into task_comment (task_id, project_id, author_user_id, body, created_at)
     select id, project_id, $2, $3, now() - make_interval(mins => $4) from task where id = $1 returning id`,
    [taskId, authorId, body, minutes],
  );
  return rows[0].id;
}

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await commentWorld();
  taskId = await insertTask(pool, w.projectId, w.boss.user.id);
});

afterEach(async () => {
  await releaseConnections();
});

describe("adding and reading", () => {
  it("adds internal comments, lists them oldest first, audits without text", async () => {
    const c = await employeeWith(COMMENTER, "Commenter");
    const a = await addComment(c.actor, {
      taskId,
      body: "First **synthetic** note",
    });
    await addComment(w.boss.actor, { taskId, body: "Second synthetic note" });
    const list = await listTaskComments(c.actor, taskId);
    expect(list.canAdd).toBe(true);
    expect(list.comments.map((x) => x.body)).toEqual([
      "First **synthetic** note",
      "Second synthetic note",
    ]);
    expect(list.comments[0].authorName).toBe(c.user.name);
    expect(list.comments[0].canEdit).toBe(true);
    expect(list.comments[1].canEdit).toBe(false);
    expect(blob(list)).not.toContain("@");

    const audit = await auditOf("task", taskId);
    const added = audit.find((e) => e.action === "task.comment_added");
    expect(added?.after).toEqual({ commentId: a.commentId });
    expect(blob(audit)).not.toContain("synthetic note");
    const { rows } = await pool.query(
      "select visibility from task_comment where id = $1",
      [a.commentId],
    );
    expect(rows[0].visibility).toBe("internal");
  });

  it("needs tasks.comment; scope gives the same not-found as a missing task", async () => {
    const viewer = await employeeWith(
      [...PROJECT_ACTIONS, ...TASKS_ALL],
      "Viewer Without Comment",
    );
    expect(
      await errorCode(addComment(viewer.actor, { taskId, body: "x" })),
    ).toBe("FORBIDDEN");
    expect((await listTaskComments(viewer.actor, taskId)).canAdd).toBe(false);

    const narrow = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own"), COMMENT],
      "Narrow",
    );
    expect(
      await errorCode(addComment(narrow.actor, { taskId, body: "x" })),
    ).toBe("NOT_FOUND");
    expect(await errorCode(listTaskComments(narrow.actor, taskId))).toBe(
      "NOT_FOUND",
    );
    expect(
      await errorCode(
        addComment(narrow.actor, {
          taskId: "00000000-0000-4000-8000-000000000003",
          body: "x",
        }),
      ),
    ).toBe("NOT_FOUND");

    // A comment on a hidden task is "Comment not found", like a missing one.
    const { commentId } = await addComment(w.boss.actor, {
      taskId,
      body: "Hidden from narrow",
    });
    expect(
      (
        await refusal(
          removeComment(narrow.actor, { commentId, expectedVersion: 1 }),
        )
      ).message,
    ).toBe(COMMENT_NOT_FOUND);
    expect(
      (
        await refusal(
          removeComment(narrow.actor, {
            commentId: "00000000-0000-4000-8000-000000000004",
            expectedVersion: 1,
          }),
        )
      ).message,
    ).toBe(COMMENT_NOT_FOUND);
  });

  it("refuses blank, too long and control-character bodies", async () => {
    expect(
      await errorCode(addComment(w.boss.actor, { taskId, body: "   " })),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        addComment(w.boss.actor, { taskId, body: "x".repeat(5001) }),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        addComment(w.boss.actor, {
          taskId,
          body: `bad${String.fromCharCode(7)}`,
        }),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        addComment(w.boss.actor, {
          taskId,
          body: "line one\nline two\ttabbed",
        }),
      ),
    ).toBe("OK");
  });
});

describe("editing", () => {
  it("lets the author edit within 15 minutes, with a version check and audit", async () => {
    const { commentId } = await addComment(w.boss.actor, {
      taskId,
      body: "Draft synthetic",
    });
    const r = await editComment(w.boss.actor, {
      commentId,
      expectedVersion: 1,
      body: "Final synthetic",
    });
    expect(r.version).toBe(2);
    expect(
      await errorCode(
        editComment(w.boss.actor, {
          commentId,
          expectedVersion: 1,
          body: "Stale",
        }),
      ),
    ).toBe("CONFLICT");
    const list = await listTaskComments(w.boss.actor, taskId);
    expect(list.comments[0].body).toBe("Final synthetic");
    expect(list.comments[0].editedAt).not.toBeNull();
    const edited = (await auditOf("task", taskId)).find(
      (e) => e.action === "task.comment_edited",
    );
    expect(edited?.after).toEqual({ commentId, bodyChanged: true });
  });

  it("refuses others' comments and edits after the window (service and database)", async () => {
    const other = await employeeWith(COMMENTER, "Other Commenter");
    const { commentId } = await addComment(w.boss.actor, {
      taskId,
      body: "Boss synthetic",
    });
    expect(
      await errorCode(
        editComment(other.actor, {
          commentId,
          expectedVersion: 1,
          body: "Hijack",
        }),
      ),
    ).toBe("FORBIDDEN");

    const old = await oldComment(w.boss.user.id, 16);
    expect(
      (
        await refusal(
          editComment(w.boss.actor, {
            commentId: old,
            expectedVersion: 1,
            body: "Late",
          }),
        )
      ).message,
    ).toBe(COMMENT_WINDOW_MESSAGE);
    expect(
      (await listTaskComments(w.boss.actor, taskId)).comments.find(
        (c) => c.id === old,
      )?.canEdit,
    ).toBe(false);
    // The database refuses it too, with its own clock.
    const err = await tx((c) =>
      c.query(
        "update task_comment set body = 'Late', edited_at = now(), version = version + 1 where id = $1",
        [old],
      ),
    );
    expect(err?.message).toContain(TASK_COMMENT_DB_MESSAGES.commentWindow);
    const ok = await oldComment(w.boss.user.id, 14);
    expect(
      await errorCode(
        editComment(w.boss.actor, {
          commentId: ok,
          expectedVersion: 1,
          body: "Just in time",
        }),
      ),
    ).toBe("OK");
  });
});

describe("removal", () => {
  it("authors remove their own; text is never returned; removal is final", async () => {
    const c = await employeeWith(COMMENTER, "Remover");
    const { commentId } = await addComment(c.actor, {
      taskId,
      body: "Synthetic to remove",
    });
    await removeComment(c.actor, { commentId, expectedVersion: 1 });
    const list = await listTaskComments(w.boss.actor, taskId);
    expect(list.comments[0]).toMatchObject({
      removed: true,
      body: null,
      canEdit: false,
      canRemove: false,
    });
    expect(blob(list)).not.toContain("Synthetic to remove");
    expect(
      (await refusal(removeComment(c.actor, { commentId, expectedVersion: 2 })))
        .message,
    ).toBe(COMMENT_REMOVED_MESSAGE);
    expect(
      (
        await refusal(
          editComment(c.actor, { commentId, expectedVersion: 2, body: "Back" }),
        )
      ).message,
    ).toBe(COMMENT_REMOVED_MESSAGE);
    // Kept in the database (soft removal), never deleted.
    const { rows } = await pool.query(
      "select removed_at, removed_by from task_comment where id = $1",
      [commentId],
    );
    expect(rows[0].removed_at).not.toBeNull();
    expect(rows[0].removed_by).toBe(c.user.id);
    const removed = (await auditOf("task", taskId)).find(
      (e) => e.action === "task.comment_removed",
    );
    expect(removed?.after).toEqual({
      commentId,
      removed: true,
      byAuthor: true,
    });
  });

  it("moderators (tasks.update + tasks.view at All) remove others' comments; others cannot", async () => {
    const author = await employeeWith(COMMENTER, "Author");
    const { commentId } = await addComment(author.actor, {
      taskId,
      body: "Moderated synthetic",
    });
    const peer = await employeeWith(COMMENTER, "Peer");
    expect(
      await errorCode(
        removeComment(peer.actor, { commentId, expectedVersion: 1 }),
      ),
    ).toBe("FORBIDDEN");

    const assignedEditor = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("assigned"), COMMENT],
      "Assigned Editor",
    );
    await onTeam(w.projectId, assignedEditor.user.id);
    expect(
      await errorCode(
        removeComment(assignedEditor.actor, { commentId, expectedVersion: 1 }),
      ),
    ).toBe("FORBIDDEN");

    await removeComment(w.boss.actor, { commentId, expectedVersion: 1 });
    const removed = (await auditOf("task", taskId)).find(
      (e) => e.action === "task.comment_removed",
    );
    expect(removed?.after).toMatchObject({ byAuthor: false });
  });
});

describe("read-only projects", () => {
  it("allows comments on closed tasks of open projects", async () => {
    await completeTask(pool, taskId);
    expect(
      await errorCode(
        addComment(w.boss.actor, { taskId, body: "After completion" }),
      ),
    ).toBe("OK");
  });

  it("refuses writes in completed and archived projects", async () => {
    const { commentId } = await addComment(w.boss.actor, {
      taskId,
      body: "Before closing",
    });
    await cancelTask(pool, taskId);
    await completeProject(pool, w.projectId);
    expect(
      await errorCode(addComment(w.boss.actor, { taskId, body: "Closed" })),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        editComment(w.boss.actor, {
          commentId,
          expectedVersion: 1,
          body: "Closed",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        removeComment(w.boss.actor, { commentId, expectedVersion: 1 }),
      ),
    ).toBe("CONFLICT");
    expect((await listTaskComments(w.boss.actor, taskId)).canAdd).toBe(false);
    await archiveProject(pool, w.projectId);
    expect(
      await errorCode(addComment(w.boss.actor, { taskId, body: "Archived" })),
    ).toBe("CONFLICT");
    // The database refuses it too.
    const err = await tx((c) =>
      c.query(
        "insert into task_comment (task_id, project_id, author_user_id, body) select id, project_id, owner_user_id, 'x' from task where id = $1",
        [taskId],
      ),
    );
    expect(err).not.toBeNull();
  });
});

describe("database guards (migration 0011)", () => {
  it("refuses deletes, truncation, identity changes, future dates and unedited starts", async () => {
    const id = await oldComment(w.boss.user.id, 1);
    expect(
      (await tx((c) => c.query("delete from task_comment where id = $1", [id])))
        ?.message,
    ).toContain(TASK_COMMENT_DB_MESSAGES.commentDelete);
    expect(await tx((c) => c.query("truncate task_comment"))).not.toBeNull();
    const other = await employeeWith([], "Identity Thief");
    expect(
      (
        await tx((c) =>
          c.query("update task_comment set author_user_id = $2 where id = $1", [
            id,
            other.user.id,
          ]),
        )
      )?.message,
    ).toContain(TASK_COMMENT_DB_MESSAGES.commentIdentity);
    expect(
      (
        await tx((c) =>
          c.query(
            "insert into task_comment (task_id, project_id, author_user_id, body, created_at) select id, project_id, owner_user_id, 'x', now() + interval '1 hour' from task where id = $1",
            [taskId],
          ),
        )
      )?.message,
    ).toContain(TASK_COMMENT_DB_MESSAGES.commentFuture);
    expect(
      (
        await tx((c) =>
          c.query(
            "insert into task_comment (task_id, project_id, author_user_id, body, version) select id, project_id, owner_user_id, 'x', 2 from task where id = $1",
            [taskId],
          ),
        )
      )?.message,
    ).toContain(TASK_COMMENT_DB_MESSAGES.commentStart);
  });

  it("the message tables match the migration text", () => {
    for (const m of Object.values(TASK_COMMENT_DB_MESSAGES))
      expect(MIGRATION).toContain(m);
    for (const k of Object.keys(TASK_COMMENT_GUARD_MESSAGES)) {
      expect(Object.values(TASK_COMMENT_DB_MESSAGES)).toContain(k);
    }
  });

  it("the runtime role may select, insert and update comments, never delete", () => {
    const sql = readFileSync(
      join(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    );
    expect(sql).toMatch(
      /GRANT SELECT, INSERT, UPDATE ON TABLE "task_comment" TO chronexa_app;/,
    );
    expect(sql).not.toMatch(/GRANT[^;]*DELETE[^;]*"task_comment"/);
  });
});
