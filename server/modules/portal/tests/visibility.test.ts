// Phase 13.2: who may show projects, tasks and milestones to the client.
// Publishing needs its own permission everywhere a visibility can be written;
// the ordinary edit permissions are not enough. Synthetic data only.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import type { Actor } from "@/server/core/authz/actor";
import { duplicateProject } from "@/server/modules/projects/duplicate-service";
import {
  createProject,
  getProject,
  updateProject,
} from "@/server/modules/projects/project-service";
import {
  PROJECT_ACTIONS,
  projectAudit,
  projectRow,
} from "@/server/modules/projects/tests/helpers";
import { setProjectVisibility } from "@/server/modules/projects/visibility-service";
import { bulkChangePriority } from "@/server/modules/tasks/bulk-service";
import {
  createMilestone,
  listProjectMilestones,
  updateMilestone,
} from "@/server/modules/tasks/milestone-service";
import {
  createTask,
  getTask,
  updateTask,
} from "@/server/modules/tasks/task-service";
import {
  archiveProject,
  cancelProject,
  completeProject,
  completeTask,
  setMilestoneStatus,
} from "@/server/modules/tasks/tests/helpers";
import {
  EVERYTHING,
  TASKS_ALL,
  auditOf,
  employeeWith,
  milestoneOf,
  serviceWorld,
  taskOf,
  withoutKeys,
} from "@/server/modules/tasks/tests/service-helpers";
import {
  setMilestoneVisibility,
  setTaskVisibility,
} from "@/server/modules/tasks/visibility-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";

const PUBLISH = [
  "projects.manage_visibility",
  "tasks.manage_visibility",
  "tasks.manage_milestone_visibility",
];

let w: Awaited<ReturnType<typeof serviceWorld>>;
/** Every ordinary project and task permission, but none to publish. */
let editor: Actor;
/** May only view and publish. */
let publisher: Actor;
/** May do everything, but only with their own projects and tasks. */
let outsider: Actor;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await serviceWorld();
  editor = (await employeeWith(withoutKeys(EVERYTHING, PUBLISH), "Editor"))
    .actor;
  publisher = (
    await employeeWith(
      [
        ["projects.view", "all"],
        ["tasks.view", "all"],
        ["tasks.manage_milestones", null],
        ["projects.manage_visibility", null],
        ["tasks.manage_visibility", null],
        ["tasks.manage_milestone_visibility", null],
      ],
      "Publisher",
    )
  ).actor;
  outsider = (
    await employeeWith(
      [...PROJECT_ACTIONS, ...TASKS_ALL].map(
        ([k, s]) => [k, s === null ? null : "own"] as const,
      ),
      "Outsider",
    )
  ).actor;
});

const SHOW = "client_visible";
const HIDE = "internal";

describe("projects", () => {
  const set = async (actor: Actor, visibility: string) =>
    setProjectVisibility(actor, {
      projectId: w.projectId,
      expectedVersion: (await projectRow(w.projectId)).version,
      visibility,
    });
  const now = async () => (await projectRow(w.projectId)).visibility;

  it("start internal and are published only with the permission", async () => {
    expect(await now()).toBe(HIDE);
    const base = { clientId: w.clientId };
    expect(
      await errorCode(
        createProject(editor, { ...base, name: "No", visibility: SHOW }),
      ),
    ).toBe("FORBIDDEN");
    // The form always sends the setting; the default needs no permission.
    expect(
      await errorCode(
        createProject(editor, { ...base, name: "Yes", visibility: HIDE }),
      ),
    ).toBe("OK");
    const shown = await createProject(w.boss.actor, {
      ...base,
      name: "Shown",
      visibility: SHOW,
    });
    expect((await projectRow(shown.projectId)).visibility).toBe(SHOW);
    expect((await projectAudit(shown.projectId))[0].after).toMatchObject({
      visibility: SHOW,
    });
  });

  it("cannot be published or hidden with projects.update alone", async () => {
    const edit = async (over: Record<string, unknown>) =>
      updateProject(editor, {
        projectId: w.projectId,
        expectedVersion: (await projectRow(w.projectId)).version,
        ...over,
      });
    expect(await errorCode(set(editor, SHOW))).toBe("FORBIDDEN");
    expect(await errorCode(edit({ name: "Renamed", visibility: SHOW }))).toBe(
      "FORBIDDEN",
    );
    expect((await projectRow(w.projectId)).name).not.toBe("Renamed");
    await set(publisher, SHOW);
    expect(await errorCode(edit({ visibility: HIDE }))).toBe("FORBIDDEN");
    // An unchanged value beside another change is fine.
    expect(await errorCode(edit({ name: "Renamed", visibility: SHOW }))).toBe(
      "OK",
    );
    expect(await now()).toBe(SHOW);
    expect((await getProject(editor, w.projectId)).allowed).toMatchObject({
      update: true,
      manageVisibility: false,
    });
  });

  it("are published, hidden and audited inside the scope", async () => {
    expect(await errorCode(set(outsider, SHOW))).toBe("NOT_FOUND");
    const stale = {
      projectId: w.projectId,
      expectedVersion: 1,
      visibility: SHOW,
    };
    expect(await setProjectVisibility(publisher, stale)).toEqual({
      changed: true,
      version: 2,
    });
    expect(await errorCode(setProjectVisibility(publisher, stale))).toBe(
      "CONFLICT",
    );
    expect(await set(publisher, SHOW)).toEqual({ changed: false, version: 2 });
    await set(publisher, HIDE);
    expect((await projectAudit(w.projectId)).slice(-2)).toEqual([
      {
        action: "project.visibility_changed",
        before: { visibility: HIDE },
        after: { visibility: SHOW },
      },
      {
        action: "project.visibility_changed",
        before: { visibility: SHOW },
        after: { visibility: HIDE },
      },
    ]);
  });

  it.each([
    { state: "completed", close: completeProject },
    { state: "cancelled", close: cancelProject },
  ])(
    "can change both ways when $state; archived ones can only be hidden",
    async ({ close }) => {
      await close(pool, w.projectId);
      await set(publisher, SHOW);
      await set(publisher, HIDE);
      await set(publisher, SHOW);
      await archiveProject(pool, w.projectId);
      expect(
        (await getProject(publisher, w.projectId)).allowed.manageVisibility,
      ).toBe(true);
      // Nothing else rides along with hiding.
      expect(
        await errorCode(
          updateProject(w.boss.actor, {
            projectId: w.projectId,
            expectedVersion: (await projectRow(w.projectId)).version,
            name: "Changed",
            visibility: HIDE,
          }),
        ),
      ).toBe("CONFLICT");
      await set(publisher, HIDE);
      expect(await now()).toBe(HIDE);
      expect(await errorCode(set(publisher, SHOW))).toBe("CONFLICT");
      expect(
        (await getProject(publisher, w.projectId)).allowed.manageVisibility,
      ).toBe(false);
    },
  );

  it("are internal when copied from a visible project", async () => {
    await set(publisher, SHOW);
    const copy = await duplicateProject(w.boss.actor, {
      sourceProjectId: w.projectId,
      clientId: w.clientId,
      name: "Copy",
    });
    expect((await projectRow(copy.projectId)).visibility).toBe(HIDE);
  });
});

describe("tasks", () => {
  const add = (actor: Actor, over: Record<string, unknown> = {}) =>
    createTask(actor, {
      projectId: w.projectId,
      name: "Synthetic Task",
      ownerUserId: w.boss.user.id,
      ...over,
    });
  const set = async (actor: Actor, taskId: string, visibility: string) =>
    setTaskVisibility(actor, {
      taskId,
      expectedVersion: (await taskOf(taskId)).version,
      visibility,
    });

  it("need tasks.manage_visibility; create and update are not enough", async () => {
    expect(await errorCode(add(editor, { visibility: SHOW }))).toBe(
      "FORBIDDEN",
    );
    const { taskId } = await add(editor, { visibility: HIDE });
    expect(await errorCode(set(editor, taskId, SHOW))).toBe("FORBIDDEN");
    expect(
      await errorCode(
        updateTask(editor, {
          taskId,
          expectedVersion: 1,
          name: "Renamed",
          visibility: SHOW,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(await taskOf(taskId)).toMatchObject({
      name: "Synthetic Task",
      visibility: HIDE,
    });
    await set(publisher, taskId, SHOW);
    expect(
      await errorCode(
        updateTask(editor, { taskId, expectedVersion: 2, visibility: HIDE }),
      ),
    ).toBe("FORBIDDEN");
    expect((await getTask(editor, taskId)).allowed.manageVisibility).toBe(
      false,
    );
    expect(await errorCode(set(outsider, taskId, HIDE))).toBe("NOT_FOUND");
    expect((await taskOf(taskId)).visibility).toBe(SHOW);
  });

  it("change one by one: a parent does not publish its subtasks; audited", async () => {
    const parent = (await add(w.boss.actor)).taskId;
    const child = (await add(w.boss.actor, { parentTaskId: parent })).taskId;
    const leaf = (await add(w.boss.actor, { parentTaskId: child })).taskId;
    await set(publisher, parent, SHOW);
    expect((await taskOf(child)).visibility).toBe(HIDE);
    await set(publisher, leaf, SHOW);
    expect((await taskOf(leaf)).visibility).toBe(SHOW);
    expect((await auditOf("task", leaf)).at(-1)).toEqual({
      action: "task.visibility_changed",
      actorUserId: publisher.userId,
      before: { visibility: HIDE },
      after: { visibility: SHOW },
    });
  });

  it("can change in a closed project, with nothing else, but not in an archived one", async () => {
    const { taskId } = await add(w.boss.actor);
    await completeTask(pool, taskId);
    await completeProject(pool, w.projectId);
    await set(publisher, taskId, SHOW);
    await set(publisher, taskId, HIDE);
    await set(publisher, taskId, SHOW);
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId,
          expectedVersion: (await taskOf(taskId)).version,
          visibility: HIDE,
        }),
      ),
    ).toBe("CONFLICT");
    expect((await getTask(publisher, taskId)).allowed).toMatchObject({
      update: false,
      manageVisibility: true,
    });
    await archiveProject(pool, w.projectId);
    expect(await errorCode(set(publisher, taskId, HIDE))).toBe("CONFLICT");
    expect((await taskOf(taskId)).visibility).toBe(SHOW);
  });

  it("are not published by bulk changes", async () => {
    const { taskId } = await add(w.boss.actor);
    await bulkChangePriority(editor, {
      tasks: [{ taskId, expectedVersion: 1 }],
      priority: "urgent",
      visibility: SHOW,
    });
    expect(await taskOf(taskId)).toMatchObject({
      priority: "urgent",
      visibility: HIDE,
    });
  });
});

describe("milestones", () => {
  const add = (actor: Actor, over: Record<string, unknown> = {}) =>
    createMilestone(actor, {
      projectId: w.projectId,
      name: "Synthetic Milestone",
      ...over,
    });
  const set = async (actor: Actor, milestoneId: string, visibility: string) =>
    setMilestoneVisibility(actor, {
      milestoneId,
      expectedVersion: (await milestoneOf(milestoneId)).version,
      visibility,
    });

  it("need their own permission; manage_milestones is not enough", async () => {
    expect(await errorCode(add(editor, { visibility: SHOW }))).toBe(
      "FORBIDDEN",
    );
    const { milestoneId } = await add(editor);
    expect(await errorCode(set(editor, milestoneId, SHOW))).toBe("FORBIDDEN");
    expect(
      await errorCode(
        updateMilestone(editor, {
          milestoneId,
          expectedVersion: 1,
          name: "Renamed",
          visibility: SHOW,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(await milestoneOf(milestoneId)).toMatchObject({
      name: "Synthetic Milestone",
      visibility: HIDE,
    });
    expect(await errorCode(set(outsider, milestoneId, SHOW))).toBe("NOT_FOUND");
    expect((await listProjectMilestones(editor, w.projectId)).allowed).toEqual({
      manage: true,
      manageVisibility: false,
    });
  });

  it("are published and hidden, also in a closed project; audited", async () => {
    const { milestoneId } = await add(w.boss.actor);
    await set(publisher, milestoneId, SHOW);
    expect((await auditOf("milestone", milestoneId)).at(-1)).toEqual({
      action: "milestone.visibility_changed",
      actorUserId: publisher.userId,
      before: { visibility: HIDE },
      after: { visibility: SHOW },
    });
    await setMilestoneStatus(pool, milestoneId, "completed");
    await completeProject(pool, w.projectId);
    await set(publisher, milestoneId, HIDE);
    await set(publisher, milestoneId, SHOW);
    expect(
      (await listProjectMilestones(publisher, w.projectId)).allowed,
    ).toEqual({ manage: false, manageVisibility: true });
    await archiveProject(pool, w.projectId);
    expect(await errorCode(set(publisher, milestoneId, HIDE))).toBe("CONFLICT");
    expect((await milestoneOf(milestoneId)).visibility).toBe(SHOW);
  });
});
