// Phase 13.4.2: client notes of tasks and subtasks. Their own permission is
// needed on every way to write them, they never touch the description or the
// visibility, and the audit log records each change without the text.
// Synthetic data only. The client side is in portal/tests/query.test.ts.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import type { Actor } from "@/server/core/authz/actor";
import { listTaskActivity } from "@/server/modules/tasks/activity-service";
import {
  bulkChangeMilestone,
  bulkChangePriority,
} from "@/server/modules/tasks/bulk-service";
import { setTaskClientNotes } from "@/server/modules/tasks/client-notes-service";
import { taskFormOptions } from "@/server/modules/tasks/options-service";
import {
  createTask,
  getTask,
  updateTask,
} from "@/server/modules/tasks/task-service";
import { setTaskVisibility } from "@/server/modules/tasks/visibility-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  archiveProject,
  completeProject,
  completeTask,
  insertTask,
} from "./helpers";
import {
  EVERYTHING,
  auditOf,
  blob,
  employeeWith,
  serviceWorld,
  taskOf,
  withoutKeys,
} from "./service-helpers";

const KEY = "tasks.manage_client_notes";
const NOTES = "Synthetic **client** update 5c1d";
const DESCRIPTION = "Synthetic internal description 7f3a";

let w: Awaited<ReturnType<typeof serviceWorld>>;
let ctx: Awaited<ReturnType<typeof setupAccess>>;
/** Every project and task permission except the one for client notes. */
let editor: Actor;
/** May only view tasks and write client notes. */
let writer: Actor;
/** Holds the permission, but sees only their own tasks. */
let outsider: Actor;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  w = await serviceWorld();
  editor = (await employeeWith(withoutKeys(EVERYTHING, [KEY]), "Editor")).actor;
  writer = (
    await employeeWith(
      [
        ["projects.view", "all"],
        ["tasks.view", "all"],
        [KEY, null],
      ],
      "Writer",
    )
  ).actor;
  outsider = (
    await employeeWith(
      EVERYTHING.map(
        ([k, s]) => [k, s === null ? null : ("own" as const)] as const,
      ),
      "Outsider",
    )
  ).actor;
});

const add = async (over: Record<string, unknown> = {}, actor = w.boss.actor) =>
  (
    await createTask(actor, {
      projectId: w.projectId,
      name: "Synthetic Task",
      description: DESCRIPTION,
      ownerUserId: w.boss.user.id,
      ...over,
    })
  ).taskId;
const write = async (
  actor: Actor,
  taskId: string,
  clientNotes: string | null,
) =>
  setTaskClientNotes(actor, {
    taskId,
    expectedVersion: (await taskOf(taskId)).version,
    clientNotes,
  });
const edit = async (
  actor: Actor,
  taskId: string,
  over: Record<string, unknown>,
) =>
  updateTask(actor, {
    taskId,
    expectedVersion: (await taskOf(taskId)).version,
    ...over,
  });
const noteAudit = async (taskId: string) =>
  (await auditOf("task", taskId)).filter(
    (a) => a.action === "task.client_notes_changed",
  );
const entry = (actor: Actor, before: boolean, after: boolean) => ({
  action: "task.client_notes_changed",
  actorUserId: actor.userId,
  before: { hasClientNotes: before },
  after: {
    projectId: w.projectId,
    hasClientNotes: after,
    clientNotesChanged: true,
  },
});

describe("database", () => {
  it("has an optional column without a default, limited in length", async () => {
    const { rows } = await pool.query(
      `select data_type, is_nullable, column_default from information_schema.columns
        where table_name = 'task' and column_name = 'client_notes'`,
    );
    expect(rows).toEqual([
      { data_type: "text", is_nullable: "YES", column_default: null },
    ]);
    // Written without the column, as every task before the migration.
    const parentId = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId,
    });
    for (const id of [parentId, child])
      expect((await taskOf(id)).clientNotes).toBeNull();
    const set = (length: number) =>
      pool.query(
        "update task set client_notes = repeat('x', $2), version = version + 1 where id = $1",
        [child, length],
      );
    await set(10_000);
    await expect(set(10_001)).rejects.toMatchObject({
      constraint: "task_client_notes_length_ck",
    });
  });

  it("migration 0017 only adds the column and its check", () => {
    const sql = readFileSync("db/migrations/0017_task_client_notes.sql", "utf8")
      .split("--> statement-breakpoint")
      .map((s) => s.trim());
    expect(sql).toHaveLength(2);
    expect(sql[0]).toBe('ALTER TABLE "task" ADD COLUMN "client_notes" text;');
    expect(sql[1]).toMatch(
      /^ALTER TABLE "task" ADD CONSTRAINT "task_client_notes_length_ck" CHECK \([^;]+\);$/,
    );
    const meta = (name: string) =>
      JSON.parse(readFileSync(`db/migrations/meta/${name}.json`, "utf8"));
    const [before, after] = [meta("0016_snapshot"), meta("0017_snapshot")];
    expect(after.prevId).toBe(before.id);
    const table = after.tables["public.task"];
    expect(table.columns.client_notes.notNull).toBe(false);
    delete table.columns.client_notes;
    delete table.checkConstraints.task_client_notes_length_ck;
    expect(after.tables).toEqual(before.tables);
    expect(
      meta("_journal").entries.find((e: { idx: number }) => e.idx === 17).tag,
    ).toBe("0017_task_client_notes");
  });
});

describe("permission", () => {
  it("is needed on every way to write the notes; editing tasks is not enough", async () => {
    expect(await errorCode(add({ clientNotes: NOTES }, editor))).toBe(
      "FORBIDDEN",
    );
    // The form without the section, or an empty field, needs nothing.
    const taskId = await add({ clientNotes: "" }, editor);
    expect((await taskOf(taskId)).clientNotes).toBeNull();
    expect(await errorCode(write(editor, taskId, NOTES))).toBe("FORBIDDEN");
    expect(
      await errorCode(
        edit(editor, taskId, { name: "Renamed", clientNotes: NOTES }),
      ),
    ).toBe("FORBIDDEN");
    expect(await taskOf(taskId)).toMatchObject({
      name: "Synthetic Task",
      clientNotes: null,
    });
    await write(writer, taskId, NOTES);
    // Neither may they be changed or cleared.
    for (const clientNotes of ["Other", "", null])
      expect(await errorCode(edit(editor, taskId, { clientNotes }))).toBe(
        "FORBIDDEN",
      );
    // Ordinary edits, also with the same notes beside them, still work.
    await edit(editor, taskId, { name: "Renamed", clientNotes: NOTES });
    expect(await taskOf(taskId)).toMatchObject({
      name: "Renamed",
      clientNotes: NOTES,
    });
    expect(await noteAudit(taskId)).toHaveLength(1);
  });

  it("is enough without tasks.update, for Super Admin too, inside the scope only", async () => {
    const taskId = await add();
    await write(writer, taskId, NOTES);
    expect(await errorCode(edit(writer, taskId, { name: "No" }))).toBe(
      "FORBIDDEN",
    );
    await write(ctx.superAdmin, taskId, "From Super Admin");
    expect((await taskOf(taskId)).clientNotes).toBe("From Super Admin");
    expect(await errorCode(write(outsider, taskId, NOTES))).toBe("NOT_FOUND");
    // Holding the permission without the tasks.view it requires.
    const noView = await employeeWith([[KEY, null]], "No View");
    expect(await errorCode(write(noView.actor, taskId, NOTES))).toBe(
      "MISSING_PREREQUISITE",
    );
    // The other way round: seeing the task without the permission.
    const viewer = await employeeWith(
      [
        ["projects.view", "all"],
        ["tasks.view", "all"],
      ],
      "Viewer",
    );
    expect(await errorCode(write(viewer.actor, taskId, NOTES))).toBe(
      "FORBIDDEN",
    );
    expect((await taskOf(taskId)).clientNotes).toBe("From Super Admin");
  });

  it("cannot be bypassed by bulk changes or the visibility", async () => {
    const taskId = await add();
    const tasks = async () => [
      { taskId, expectedVersion: (await taskOf(taskId)).version },
    ];
    await bulkChangePriority(editor, {
      tasks: await tasks(),
      priority: "urgent",
      clientNotes: NOTES,
    });
    await bulkChangeMilestone(editor, {
      tasks: await tasks(),
      milestoneId: null,
      clientNotes: NOTES,
    });
    await setTaskVisibility(editor, {
      ...(await tasks())[0],
      visibility: "client_visible",
      clientNotes: NOTES,
    });
    expect(await taskOf(taskId)).toMatchObject({
      priority: "urgent",
      visibility: "client_visible",
      clientNotes: null,
    });
  });

  it("decides what the staff screens offer; viewers read the notes", async () => {
    const taskId = await add({ clientNotes: NOTES });
    for (const [actor, may] of [
      [writer, true],
      [w.boss.actor, true],
      [editor, false],
    ] as const) {
      const t = await getTask(actor, taskId);
      expect(t.clientNotes).toBe(NOTES);
      expect(t.allowed.manageClientNotes).toBe(may);
      expect(
        (await taskFormOptions(actor, { projectId: w.projectId }))
          .canManageClientNotes,
      ).toBe(may);
    }
  });
});

describe("notes", () => {
  it("are kept per task and subtask, apart from description and visibility", async () => {
    const parent = await add({ clientNotes: NOTES });
    const child = await add({ parentTaskId: parent, clientNotes: "Child" });
    await write(w.boss.actor, child, "  Child 2\r\n<script>x</script>  ");
    expect(await taskOf(parent)).toMatchObject({
      clientNotes: NOTES,
      description: DESCRIPTION,
      visibility: "internal",
    });
    // Kept as written; the renderer never outputs raw HTML.
    expect(await taskOf(child)).toMatchObject({
      clientNotes: "Child 2\n<script>x</script>",
      description: DESCRIPTION,
      visibility: "internal",
    });
    // Left out of an edit: unchanged, not cleared.
    await edit(w.boss.actor, parent, { description: "Changed" });
    expect((await taskOf(parent)).clientNotes).toBe(NOTES);
  });

  it("refuse text that is too long, control characters and an old version", async () => {
    const taskId = await add();
    for (const bad of ["x".repeat(10_001), "a\u0000b"]) {
      expect(await errorCode(write(writer, taskId, bad))).toBe("VALIDATION");
      expect(await errorCode(add({ clientNotes: bad }))).toBe("VALIDATION");
    }
    await write(writer, taskId, "x".repeat(10_000));
    // Left out is not the same as empty.
    expect(
      await errorCode(
        setTaskClientNotes(writer, { taskId, expectedVersion: 2 }),
      ),
    ).toBe("VALIDATION");
    expect((await taskOf(taskId)).clientNotes).toHaveLength(10_000);
    expect(
      await errorCode(
        setTaskClientNotes(writer, {
          taskId,
          expectedVersion: 1,
          clientNotes: NOTES,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("are read-only in a closed or archived project", async () => {
    const taskId = await add({ clientNotes: NOTES });
    await completeTask(pool, taskId);
    // A completed task of an open project can still get its last update.
    await write(writer, taskId, "Finished");
    await completeProject(pool, w.projectId);
    const refused = async () => {
      expect((await getTask(writer, taskId)).allowed.manageClientNotes).toBe(
        false,
      );
      expect(await errorCode(write(writer, taskId, null))).toBe("CONFLICT");
      expect(
        await errorCode(edit(w.boss.actor, taskId, { clientNotes: "" })),
      ).toBe("CONFLICT");
      // Not even beside the visibility change the database allows.
      await expect(
        pool.query(
          "update task set visibility = 'client_visible', client_notes = 'X', version = version + 1 where id = $1",
          [taskId],
        ),
      ).rejects.toThrow(/read-only/);
      expect((await taskOf(taskId)).clientNotes).toBe("Finished");
    };
    await refused();
    await archiveProject(pool, w.projectId);
    await refused();
  });
});

describe("audit", () => {
  it("records writing, changing and clearing with the employee, never the text", async () => {
    const taskId = await add();
    await write(writer, taskId, NOTES);
    await edit(w.boss.actor, taskId, { clientNotes: `${NOTES} v2` });
    expect(await write(writer, taskId, `${NOTES} v2`)).toMatchObject({
      changed: false,
    });
    await write(writer, taskId, "  ");
    expect((await taskOf(taskId)).clientNotes).toBeNull();
    expect(await noteAudit(taskId)).toEqual([
      entry(writer, false, true),
      entry(w.boss.actor, true, true),
      entry(writer, true, false),
    ]);
    const page = blob(await listTaskActivity(w.boss.actor, { taskId }));
    expect(page).toContain("clientNotesChanged");
    const { rows } = await pool.query(
      "select before::text, after::text from audit_log",
    );
    for (const text of [page, blob(rows)])
      expect(text).not.toContain("update 5c1d");
  });

  it("has its own entry when the notes come with other changes", async () => {
    const taskId = await add({ clientNotes: NOTES });
    expect(await noteAudit(taskId)).toEqual([entry(w.boss.actor, false, true)]);
    await edit(w.boss.actor, taskId, { name: "Renamed", clientNotes: null });
    expect(await noteAudit(taskId)).toHaveLength(2);
    const updated = (await auditOf("task", taskId)).filter(
      (a) => a.action === "task.updated",
    );
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      before: { name: "Synthetic Task" },
      after: { name: "Renamed" },
    });
  });

  it("does not record a refused change", async () => {
    const taskId = await add();
    await errorCode(write(editor, taskId, NOTES));
    await errorCode(edit(editor, taskId, { clientNotes: NOTES }));
    expect(await noteAudit(taskId)).toEqual([]);
  });
});
