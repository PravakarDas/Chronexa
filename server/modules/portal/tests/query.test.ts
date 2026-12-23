// Phase 13.4: what a client sees of their projects, and above all what not.
// Everything internal in the fixtures contains the word INTERNAL, so one
// check on the whole answer covers every field. Synthetic data only.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { companyToday } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { deactivateClient } from "@/server/modules/clients/client-service";
import { client } from "@/server/modules/clients/schema";
import { employeeWith } from "@/server/modules/clients/tests/helpers";
import {
  deactivatePortalAccess,
  disablePortal,
} from "@/server/modules/portal/access-service";
import {
  PORTAL_NOTES_PREVIEW,
  PORTAL_PROJECT_PAGE_SIZE,
  PORTAL_TASK_LIMIT,
  type PortalTask,
  getPortalProject,
  getPortalTask,
  listPortalProjects,
} from "@/server/modules/portal/query-service";
import { portalSession } from "@/server/modules/portal/schema";
import { readPortalSession } from "@/server/modules/portal/session-service";
import { createProject } from "@/server/modules/projects/project-service";
import { project } from "@/server/modules/projects/schema";
import { createMilestone } from "@/server/modules/tasks/milestone-service";
import { createTask } from "@/server/modules/tasks/task-service";
import {
  archiveProject,
  cancelProject,
  cancelTask,
  completeProject,
  completeTask,
  setMilestoneStatus,
} from "@/server/modules/tasks/tests/helpers";
import { taskOf } from "@/server/modules/tasks/tests/service-helpers";
import { setTaskClientNotes } from "@/server/modules/tasks/client-notes-service";
import { setTaskVisibility } from "@/server/modules/tasks/visibility-service";
import { setPlannedHours } from "@/server/modules/timesheets/budget-service";
import { voidEntry } from "@/server/modules/timesheets/entry-service";
import {
  TIME_BOSS,
  recordTime,
} from "@/server/modules/timesheets/tests/helpers";
import { installOutbox } from "@/test/mail";
import {
  EMAIL,
  PORTAL_MANAGER,
  accessRef,
  clientRef,
  identityId,
  insertExpired,
  portalClient,
  setPortalModule,
  setupPortal,
  signInToPortal,
} from "./login-helpers";

const OTHER = "other-user@client.test";
const SHOW = { visibility: "client_visible" };
const outbox = installOutbox();
let superAdmin: Actor;
let boss: Actor;
let clientId: string;
let token: string;

beforeEach(async () => {
  superAdmin = (await setupPortal()).ctx.superAdmin;
  const grants = new Map([...TIME_BOSS, ...PORTAL_MANAGER]);
  boss = (await employeeWith([...grants], "INTERNAL Staff Person")).actor;
  clientId = (await portalClient(boss)).clientId;
  token = await signInToPortal(outbox);
});

async function addProject(
  name: string,
  over: Record<string, unknown> = SHOW,
  owner = clientId,
) {
  const r = await createProject(boss, {
    clientId: owner,
    name,
    description: "INTERNAL description",
    internalNotes: "INTERNAL notes",
    ...over,
  });
  return r.projectId;
}
async function addTask(
  projectId: string,
  name: string,
  over: Record<string, unknown> = SHOW,
) {
  const r = await createTask(boss, {
    projectId,
    name,
    description: "INTERNAL task description",
    ...over,
  });
  return r.taskId;
}
async function addMilestone(
  projectId: string,
  name: string,
  over: Record<string, unknown> = SHOW,
) {
  const r = await createMilestone(boss, {
    projectId,
    name,
    description: "INTERNAL milestone description",
    ...over,
  });
  return r.milestoneId;
}
const list = async (t = token, id = clientId) => {
  const r = await listPortalProjects(t, id);
  if (!r) throw new Error("the dashboard was refused");
  return r;
};
const names = async () => (await list()).rows.map((r) => r.name);
const detail = async (projectId: string) => {
  const p = await getPortalProject(token, clientId, projectId);
  if (!p) throw new Error("the project was refused");
  return p;
};
/** The page of one task. */
const opened = async (projectId: string, taskId: string) => {
  const d = await getPortalTask(token, clientId, projectId, taskId);
  if (!d) throw new Error("the task was refused");
  return d;
};
/** Every shown task with its level, in page order. */
const flat = (tasks: PortalTask[], depth = 0): [PortalTask, number][] =>
  tasks.flatMap((t) => [[t, depth], ...flat(t.subtasks, depth + 1)]);
const tree = async (projectId: string) =>
  flat((await detail(projectId)).tasks!).map(([t, depth]) => [t.name, depth]);

describe("dashboard", () => {
  it("lists visible projects of every status, and nothing else", async () => {
    const done = await addProject("Completed one");
    const stopped = await addProject("Cancelled one");
    const old = await addProject("Archived one");
    await addProject("Current one");
    await addProject("INTERNAL project", {});
    const { clientId: foreign } = await portalClient(boss, OTHER);
    await addProject("INTERNAL other company", SHOW, foreign);
    await completeProject(pool, done);
    await cancelProject(pool, stopped);
    await completeProject(pool, old);
    await archiveProject(pool, old);

    const r = await list();
    expect(r.rows.map((p) => [p.name, p.status, p.archived])).toEqual([
      ["Current one", "open", false],
      ["Cancelled one", "cancelled", false],
      ["Completed one", "completed", false],
      ["Archived one", "completed", true],
    ]);
    // The total does not tell that hidden projects exist.
    expect(r).toMatchObject({ total: 4, page: 1, pages: 1 });
    expect(JSON.stringify(r)).not.toContain("INTERNAL");
  });

  it("returns exactly the client-safe fields", async () => {
    const id = await addProject("Only these", {
      ...SHOW,
      plannedStartDate: "2026-01-05",
      deadline: "2026-03-01",
    });
    // Custom status names may hold internal wording: only the category shows.
    await pool.query(
      "update project_status set label = 'INTERNAL ' || label, version = version + 1",
    );
    expect((await list()).rows).toEqual([
      {
        id,
        name: "Only these",
        status: "open",
        startDate: "2026-01-05",
        deadline: "2026-03-01",
        completedDate: null,
        archived: false,
        progress: { state: "empty" },
        billableMinutes: 0,
      },
    ]);
  });

  it("is empty without visible projects, and pages without hidden ones", async () => {
    await addProject("INTERNAL project", {});
    expect(await list()).toEqual({ rows: [], total: 0, page: 1, pages: 1 });
    for (let i = 0; i <= PORTAL_PROJECT_PAGE_SIZE; i += 1)
      await addProject(`Project ${String(i).padStart(2, "0")}`);
    const first = await list();
    expect(first.rows).toHaveLength(PORTAL_PROJECT_PAGE_SIZE);
    expect(first).toMatchObject({
      total: PORTAL_PROJECT_PAGE_SIZE + 1,
      pages: 2,
    });
    // Past the end and below the start stay inside.
    for (const [asked, shown] of [
      [2, 2],
      [99, 2],
      [-5, 1],
    ])
      expect((await listPortalProjects(token, clientId, asked))?.page).toBe(
        shown,
      );
  });

  it("keeps working for an inactive client", async () => {
    await addProject("Still here");
    await deactivateClient(boss, await clientRef(clientId));
    expect(await names()).toEqual(["Still here"]);
  });

  it("follows the company, in one unchanged session", async () => {
    await addProject("Of the first");
    const second = (await portalClient(boss)).clientId;
    await addProject("Of the second", SHOW, second);
    const before = await db.select().from(portalSession);
    expect((await list(token, clientId)).rows.map((r) => r.name)).toEqual([
      "Of the first",
    ]);
    expect((await list(token, second)).rows.map((r) => r.name)).toEqual([
      "Of the second",
    ]);
    expect(await db.select().from(portalSession)).toEqual(before);
  });
});

describe("project", () => {
  it("shows the client notes and nothing internal", async () => {
    const id = await addProject("Website", {
      ...SHOW,
      clientNotes: "Hello **client**",
    });
    const hiddenStage = await addMilestone(id, "INTERNAL stage", {});
    await addTask(id, "INTERNAL task", {});
    const taskId = await addTask(id, "Design", {
      ...SHOW,
      milestoneId: hiddenStage,
      startDate: "2026-01-05",
      dueDate: "2026-01-09",
    });
    await recordTime(boss, id, {
      taskId,
      minutes: 60,
      billable: 45,
      description: "INTERNAL work note",
    });
    await setPlannedHours(boss, {
      projectId: id,
      expectedVersion: null,
      approvedMinutes: 98_765,
    });
    const p = await detail(id);
    expect(p).toEqual({
      id,
      name: "Website",
      status: "open",
      startDate: null,
      deadline: null,
      completedDate: null,
      archived: false,
      progress: {
        state: "progress",
        done: 0,
        total: 1,
        cancelled: 0,
        percent: 0,
      },
      billableMinutes: 45,
      clientNotes: "Hello **client**",
      tasks: [
        {
          id: taskId,
          name: "Design",
          status: "open",
          startDate: "2026-01-05",
          dueDate: "2026-01-09",
          completedDate: null,
          milestone: null,
          clientNotes: null,
          billableMinutes: 45,
          progress: null,
          subtasks: [],
        },
      ],
      taskPage: 1,
      taskPages: 1,
      moreTasks: false,
      milestones: [],
    });
    const text = JSON.stringify(p);
    for (const secret of ["INTERNAL", hiddenStage, boss.userId, "98765"])
      expect(text).not.toContain(secret);
  });

  it("keeps completed and archived projects readable", async () => {
    const id = await addProject("Old one", { ...SHOW, clientNotes: "Kept" });
    await completeTask(pool, await addTask(id, "Was done"));
    await completeProject(pool, id);
    await archiveProject(pool, id);
    expect(await detail(id)).toMatchObject({
      archived: true,
      status: "completed",
      completedDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      clientNotes: "Kept",
      progress: { done: 1, total: 1, percent: 100 },
      tasks: [{ status: "completed", completedDate: companyToday() }],
    });
  });

  it("refuses every other id alike", async () => {
    const { clientId: foreign } = await portalClient(boss, OTHER);
    const theirs = await addProject("Theirs", SHOW, foreign);
    const hidden = await addProject("INTERNAL project", {});
    const mine = await addProject("Mine");
    const taskId = await addTask(mine, "A task");
    const milestoneId = await addMilestone(mine, "A milestone");
    for (const id of [
      theirs,
      hidden,
      taskId,
      milestoneId,
      randomUUID(),
      "",
      "x' or '1'='1",
    ])
      expect(await getPortalProject(token, clientId, id), id).toBeNull();
    // Someone else's company id does not open their project either.
    expect(await getPortalProject(token, foreign, theirs)).toBeNull();
    expect(await listPortalProjects(token, foreign)).toBeNull();
    // Hidden again: gone on the next request.
    await db
      .update(project)
      .set({ visibility: "internal" })
      .where(eq(project.id, mine));
    expect(await getPortalProject(token, clientId, mine)).toBeNull();
  });
});

describe("access", () => {
  const refused = async (
    t: string | undefined,
    projectId: string,
    taskId: string,
  ) => {
    expect(await listPortalProjects(t, clientId)).toBeNull();
    expect(await getPortalProject(t, clientId, projectId)).toBeNull();
    expect(await getPortalTask(t, clientId, projectId, taskId)).toBeNull();
  };

  it("needs a live session", async () => {
    const id = await addProject("Mine");
    const taskId = await addTask(id, "A task");
    const expired = await insertExpired(portalSession, await identityId());
    for (const t of [undefined, "", "A".repeat(43), expired])
      await refused(t, id, taskId);
    await detail(id);
    await opened(id, taskId);
    await db.update(portalSession).set({ revokedAt: sql`now()` });
    await refused(token, id, taskId);
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      "the client portal is disabled",
      async () => disablePortal(boss, await clientRef(clientId)),
    ],
    [
      "access is deactivated",
      async () =>
        deactivatePortalAccess(boss, await accessRef(boss, clientId, EMAIL)),
    ],
    ["the module is off", () => setPortalModule(superAdmin, false)],
  ])("ends when %s", async (_name, end) => {
    const id = await addProject("Mine");
    const taskId = await addTask(id, "A task");
    await detail(id);
    await opened(id, taskId);
    await end();
    await refused(token, id, taskId);
  });

  it("is checked by the queries themselves, not only by revocation", async () => {
    const id = await addProject("Mine");
    const taskId = await addTask(id, "A task");
    const other = (await portalClient(boss)).clientId;
    // Straight in the table: no service ends the session, which stays good
    // for the other company.
    const set = (values: Partial<typeof client.$inferInsert>) =>
      db.update(client).set(values).where(eq(client.id, clientId));
    await set({ portalEnabled: false });
    await refused(token, id, taskId);
    await completeTask(pool, taskId);
    await completeProject(pool, id);
    await set({
      status: "inactive",
      deactivatedAt: new Date(),
      archivedAt: new Date(),
    });
    await refused(token, id, taskId);
    expect(await readPortalSession(token)).not.toBeNull();
    expect(await listPortalProjects(token, other)).not.toBeNull();
  });
});

describe("tasks", () => {
  it("shows visible tasks in order, under their nearest visible parent only", async () => {
    const id = await addProject("Tree");
    const a = await addTask(id, "A");
    const a1 = await addTask(id, "A1", { ...SHOW, parentTaskId: a });
    await addTask(id, "A1a", { ...SHOW, parentTaskId: a1 });
    await addTask(id, "INTERNAL child", { parentTaskId: a });
    const hidden = await addTask(id, "INTERNAL parent", {});
    const b = await addTask(id, "B", { ...SHOW, parentTaskId: hidden });
    await addTask(id, "B1", { ...SHOW, parentTaskId: b });
    // Visible, internal, visible: the lowest is top-level, not under A.
    const gap = await addTask(id, "INTERNAL gap", { parentTaskId: a });
    await addTask(id, "C", { ...SHOW, parentTaskId: gap });
    // An explicit order wins over the order of creation.
    const first = await addTask(id, "First");
    await pool.query(
      "update task set sort_order = -1, version = version + 1 where id = $1",
      [first],
    );

    expect(await tree(id)).toEqual([
      ["First", 0],
      ["A", 0],
      ["A1", 1],
      ["A1a", 2],
      ["B", 0],
      ["B1", 1],
      ["C", 0],
    ]);
    const text = JSON.stringify(await detail(id));
    for (const secret of ["INTERNAL", hidden, gap])
      expect(text).not.toContain(secret);
  });

  it("follows a change of visibility on the next request", async () => {
    const id = await addProject("Changes");
    const taskId = await addTask(id, "Sometimes", {});
    expect(await tree(id)).toEqual([]);
    for (const [visibility, shown] of [
      ["client_visible", 1],
      ["internal", 0],
    ] as const) {
      await setTaskVisibility(boss, {
        taskId,
        expectedVersion: (await taskOf(taskId)).version,
        visibility,
      });
      expect(await tree(id)).toHaveLength(shown);
    }
  });
});

/** `n` tasks more like `template`, by SQL: the services add one at a time. */
async function bulk(
  template: string,
  n: number,
  o: { parent?: string; visibility?: string; name?: string } = {},
) {
  await pool.query(
    `insert into task (project_id, parent_task_id, name, status_id,
       status_category, owner_user_id, visibility, sort_order)
     select t.project_id, $3::uuid, $4 || ' ' || n, t.status_id,
       t.status_category, t.owner_user_id, $5::record_visibility, t.sort_order + n
     from task t, generate_series(1, $2::int) n where t.id = $1`,
    [
      template,
      n,
      o.parent ?? null,
      o.name ?? "Task",
      o.visibility ?? "client_visible",
    ],
  );
}
const taskNamed = async (projectId: string, name: string) =>
  (
    await pool.query<{ id: string }>(
      "select id from task where project_id = $1 and name = $2",
      [projectId, name],
    )
  ).rows[0].id;
const onPage = async (projectId: string, page: number) => {
  const p = await getPortalProject(token, clientId, projectId, page);
  if (!p) throw new Error("the project was refused");
  return p;
};
const subtaskPage = async (projectId: string, taskId: string, page: number) => {
  const d = await getPortalTask(token, clientId, projectId, taskId, page);
  if (!d) throw new Error("the task was refused");
  return d;
};
const ids = (tasks: PortalTask[]) => flat(tasks).map(([t]) => t.id);

describe("task pages", () => {
  it("puts exactly the limit on one page", async () => {
    const id = await addProject("Exactly full");
    await bulk(await addTask(id, "Task 0"), PORTAL_TASK_LIMIT - 1);
    for (const n of [1, 2]) {
      const p = await onPage(id, n);
      expect([p.taskPage, p.taskPages, p.moreTasks]).toEqual([1, 1, false]);
      expect(p.tasks).toHaveLength(PORTAL_TASK_LIMIT);
    }
  });

  it("splits more tasks into pages, each task once, with the same figures", async () => {
    const id = await addProject("Very large");
    const first = await addTask(id, "Task 0");
    await bulk(first, PORTAL_TASK_LIMIT + 4);
    // Counted, they would make a third page.
    await bulk(first, PORTAL_TASK_LIMIT, {
      visibility: "internal",
      name: "INTERNAL",
    });
    const last = await taskNamed(id, `Task ${PORTAL_TASK_LIMIT + 4}`);
    await recordTime(boss, id, { taskId: first, minutes: 20, billable: 20 });
    await recordTime(boss, id, { taskId: last, minutes: 30, billable: 30 });
    await recordTime(boss, id, {
      taskId: await taskNamed(id, "INTERNAL 1"),
      minutes: 7,
      billable: 7,
    });

    const one = await onPage(id, 1);
    const two = await onPage(id, 2);
    expect([one.taskPage, one.taskPages, two.taskPage, two.taskPages]).toEqual([
      1, 2, 2, 2,
    ]);
    expect(one.tasks).toHaveLength(PORTAL_TASK_LIMIT);
    expect(one.tasks![0].name).toBe("Task 0");
    expect(two.tasks!.map((t) => t.name)).toEqual(
      [0, 1, 2, 3, 4].map((k) => `Task ${PORTAL_TASK_LIMIT + k}`),
    );
    const all = [...ids(one.tasks!), ...ids(two.tasks!)];
    expect(new Set(all).size).toBe(PORTAL_TASK_LIMIT + 5);
    expect(JSON.stringify([one, two])).not.toContain("INTERNAL");

    // Figures of the whole project, the same on every page and in the list.
    expect(one.progress).toMatchObject({ total: PORTAL_TASK_LIMIT + 5 });
    expect(two.progress).toEqual(one.progress);
    expect((await list()).rows[0].progress).toEqual(one.progress);
    expect([one.billableMinutes, two.billableMinutes]).toEqual([57, 57]);
    expect(two.tasks!.at(-1)!.billableMinutes).toBe(30);
    expect(one.tasks![0].billableMinutes).toBe(20);
    // A task opens from any page.
    expect((await opened(id, last)).task.name).toBe(
      `Task ${PORTAL_TASK_LIMIT + 4}`,
    );

    // Any other page number gives the nearest page.
    for (const [asked, given] of [
      [0, 1],
      [-3, 1],
      [Number.NaN, 1],
      [2.7, 2],
      [99, 2],
      [Number.MAX_SAFE_INTEGER, 2],
    ])
      expect((await onPage(id, asked)).taskPage, String(asked)).toBe(given);
  });

  it("keeps each task with its visible subtasks on one page", async () => {
    const id = await addProject("Grouped");
    const a = await addTask(id, "A");
    await bulk(a, 600, { parent: a, name: "A" });
    await bulk(a, 600, { parent: a, name: "INTERNAL", visibility: "internal" });
    const b = await addTask(id, "B");
    await bulk(b, 600, { parent: b, name: "B" });
    await addTask(id, "C");

    const one = await onPage(id, 1);
    const two = await onPage(id, 2);
    expect(one.taskPages).toBe(2);
    expect(one.tasks!.map((t) => t.name)).toEqual(["A"]);
    expect(one.tasks![0].subtasks).toHaveLength(600);
    expect(one.tasks![0].progress).toMatchObject({ total: 600 });
    expect(two.tasks!.map((t) => t.name)).toEqual(["B", "C"]);
    expect(two.tasks![0].subtasks).toHaveLength(600);
    expect(JSON.stringify(one)).not.toContain("INTERNAL");
    expect(one.moreTasks || two.moreTasks).toBe(false);
  });

  it("gives a larger task a page alone, and its own page all its subtasks", async () => {
    const id = await addProject("One big task");
    const big = await addTask(id, "Big");
    await bulk(big, PORTAL_TASK_LIMIT + 500, { parent: big, name: "Sub" });
    await addTask(id, "Small");
    const sub = await taskNamed(id, `Sub ${PORTAL_TASK_LIMIT + 500}`);
    await recordTime(boss, id, { taskId: sub, minutes: 15, billable: 15 });

    const one = await onPage(id, 1);
    expect([one.taskPages, one.moreTasks]).toEqual([2, true]);
    expect(one.tasks!.map((t) => t.name)).toEqual(["Big"]);
    expect(flat(one.tasks!)).toHaveLength(PORTAL_TASK_LIMIT);
    expect((await onPage(id, 2)).tasks!.map((t) => t.name)).toEqual(["Small"]);

    const first = await subtaskPage(id, big, 1);
    const second = await subtaskPage(id, big, 2);
    expect([first.page, first.pages, first.moreTasks]).toEqual([1, 2, false]);
    expect(first.task.subtasks).toHaveLength(PORTAL_TASK_LIMIT);
    expect(second.task.subtasks).toHaveLength(500);
    expect(second.task.subtasks.at(-1)).toMatchObject({
      id: sub,
      billableMinutes: 15,
    });
    for (const d of [first, second]) {
      expect(d.task.progress).toMatchObject({ total: PORTAL_TASK_LIMIT + 500 });
      expect(d.task.billableMinutes).toBe(15);
    }
    const both = [...ids(first.task.subtasks), ...ids(second.task.subtasks)];
    expect(new Set(both).size).toBe(PORTAL_TASK_LIMIT + 500);
    // A task without visible subtasks has one empty page.
    expect(await subtaskPage(id, sub, 3)).toMatchObject({
      page: 1,
      pages: 1,
      task: { subtasks: [] },
    });
  });

  it("checks the company, the project and its visibility on every page", async () => {
    const id = await addProject("Archived large");
    const first = await addTask(id, "Task 0");
    await bulk(first, PORTAL_TASK_LIMIT);
    await addTask(id, "INTERNAL archived", {});
    // A project is completed only after its tasks, then archived.
    const { rows } = await pool.query<{ id: string }>(
      "select id from task where project_id = $1",
      [id],
    );
    for (const r of rows) await completeTask(pool, r.id);
    await completeProject(pool, id);
    await archiveProject(pool, id);
    const pages = [await onPage(id, 1), await onPage(id, 2)];
    expect(pages[1]).toMatchObject({
      archived: true,
      taskPage: 2,
      taskPages: 2,
      tasks: [{ name: `Task ${PORTAL_TASK_LIMIT}`, status: "completed" }],
    });
    expect(pages[0].tasks).toHaveLength(PORTAL_TASK_LIMIT);
    expect(pages[1].progress).toEqual(pages[0].progress);
    expect(JSON.stringify(pages)).not.toContain("INTERNAL");

    const hidden = await addProject("INTERNAL large", {});
    await bulk(await addTask(hidden, "Hidden 0", {}), PORTAL_TASK_LIMIT);
    const other = (await portalClient(boss, OTHER)).clientId;
    const theirs = await addProject("Theirs", SHOW, other);
    const theirTask = await addTask(theirs, "Their task");
    for (const [c, p] of [
      [clientId, hidden],
      [clientId, theirs],
      [other, theirs],
      [other, id],
    ])
      for (const n of [1, 2])
        expect(
          await getPortalProject(token, c, p, n),
          `${c} ${p} ${n}`,
        ).toBeNull();
    expect(
      await getPortalTask(token, clientId, theirs, theirTask, 2),
    ).toBeNull();
    expect(await getPortalTask(token, other, theirs, theirTask, 1)).toBeNull();
  });
});

describe("one task", () => {
  it("returns exactly the client-safe fields, as in the project's tree", async () => {
    const id = await addProject("Website");
    const stage = await addMilestone(id, "Stage one");
    const hiddenStage = await addMilestone(id, "INTERNAL stage", {});
    const top = await addTask(id, "Top");
    const taskId = await addTask(id, "Design", {
      ...SHOW,
      parentTaskId: top,
      milestoneId: stage,
      clientNotes: "Hello **task**",
      startDate: "2026-01-05",
      dueDate: "2026-01-09",
    });
    const under = (name: string, over = {}) =>
      addTask(id, name, { ...SHOW, parentTaskId: taskId, ...over });
    const done = await under("Done", { milestoneId: hiddenStage });
    const open = await under("Open");
    const internal = await under("INTERNAL child", {
      visibility: "internal",
      clientNotes: "INTERNAL, not shown yet",
    });
    for (const [target, minutes, billable] of [
      [taskId, 60, 45],
      [done, 30, 10],
      [internal, 90, 77],
    ] as const)
      await recordTime(boss, id, {
        taskId: target,
        minutes,
        billable,
        description: "INTERNAL work note",
      });
    await completeTask(pool, done);
    await setPlannedHours(boss, {
      projectId: id,
      expectedVersion: null,
      approvedMinutes: 98_765,
    });

    const d = await opened(id, taskId);
    const leaf = {
      status: "open",
      startDate: null,
      dueDate: null,
      completedDate: null,
      milestone: null,
      clientNotes: null,
      billableMinutes: 0,
      progress: null,
      subtasks: [],
    };
    expect(d).toEqual({
      project: { id, name: "Website", archived: false },
      path: [{ id: top, name: "Top" }],
      task: {
        id: taskId,
        name: "Design",
        status: "open",
        startDate: "2026-01-05",
        dueDate: "2026-01-09",
        completedDate: null,
        milestone: "Stage one",
        clientNotes: "Hello **task**",
        // Without the internal subtask's 77.
        billableMinutes: 55,
        progress: {
          state: "progress",
          done: 1,
          total: 2,
          cancelled: 0,
          percent: 50,
        },
        subtasks: [
          {
            ...leaf,
            id: done,
            name: "Done",
            status: "completed",
            completedDate: companyToday(),
            billableMinutes: 10,
          },
          { ...leaf, id: open, name: "Open" },
        ],
      },
      page: 1,
      pages: 1,
      moreTasks: false,
    });
    const text = JSON.stringify(d);
    for (const secret of [
      "INTERNAL",
      internal,
      hiddenStage,
      boss.userId,
      "98765",
      "TSK-",
    ])
      expect(text).not.toContain(secret);

    // Every task opens with the figures the project page gives it.
    for (const [t] of flat((await detail(id)).tasks!))
      expect((await opened(id, t.id)).task).toEqual(t);
  });

  it("opens below an internal parent, without a trace of it", async () => {
    const id = await addProject("Gaps");
    const top = await addTask(id, "Top");
    const gap = await addTask(id, "INTERNAL gap", { parentTaskId: top });
    const below = await addTask(id, "Below", { ...SHOW, parentTaskId: gap });
    const last = await addTask(id, "Last", { ...SHOW, parentTaskId: below });
    const d = await opened(id, below);
    expect(d.path).toEqual([]);
    expect(JSON.stringify(d)).not.toContain("INTERNAL");
    expect(JSON.stringify(d)).not.toContain(gap);
    expect((await opened(id, last)).path).toEqual([
      { id: below, name: "Below" },
    ]);
    // Nor does the visible task above it tell that something is below.
    expect((await opened(id, top)).task).toMatchObject({
      progress: null,
      subtasks: [],
    });
  });

  it("refuses every other id alike", async () => {
    // The same person has access to both companies.
    const other = (await portalClient(boss)).clientId;
    const theirs = await addProject("Theirs", SHOW, other);
    const theirTask = await addTask(theirs, "Their task");
    const { clientId: foreign } = await portalClient(boss, OTHER);
    const foreignProject = await addProject("Foreign", SHOW, foreign);
    const foreignTask = await addTask(foreignProject, "Foreign task");
    const mine = await addProject("Mine");
    const taskId = await addTask(mine, "A task");
    const second = await addProject("Second");
    const hidden = await addProject("INTERNAL project", {});
    const inHidden = await addTask(hidden, "Visible in a hidden project");
    const internal = await addTask(mine, "INTERNAL task", {});
    const internalChild = await addTask(mine, "INTERNAL child", {
      parentTaskId: taskId,
    });
    await opened(mine, taskId);
    expect(await getPortalTask(token, other, theirs, theirTask)).not.toBeNull();

    for (const [c, p, t] of [
      [clientId, mine, internal],
      [clientId, mine, internalChild],
      [clientId, mine, theirTask],
      [clientId, mine, foreignTask],
      [clientId, mine, mine],
      [clientId, mine, randomUUID()],
      [clientId, mine, ""],
      [clientId, mine, "x' or '1'='1"],
      [clientId, "not-an-id", taskId],
      [clientId, second, taskId],
      [clientId, theirs, theirTask],
      [clientId, hidden, inHidden],
      [other, mine, taskId],
      [foreign, foreignProject, foreignTask],
    ])
      expect(await getPortalTask(token, c, p, t), `${c} ${p} ${t}`).toBeNull();

    // Hidden again: gone on the next request.
    await setTaskVisibility(boss, {
      taskId,
      expectedVersion: (await taskOf(taskId)).version,
      visibility: "internal",
    });
    expect(await getPortalTask(token, clientId, mine, taskId)).toBeNull();
  });

  it("gives client notes of visible tasks only, as they are now", async () => {
    const id = await addProject("Notes");
    const hidden = await addTask(id, "INTERNAL parent", {
      clientNotes: "INTERNAL notes",
    });
    const taskId = await addTask(id, "Below", {
      ...SHOW,
      parentTaskId: hidden,
      clientNotes: "First",
    });
    const both = async () => {
      const p = await detail(id);
      const d = await opened(id, taskId);
      expect(JSON.stringify([p, d])).not.toContain("INTERNAL");
      return [p.tasks![0].clientNotes, d.task.clientNotes];
    };
    expect(await both()).toEqual(["First", "First"]);
    const write = async (clientNotes: string | null) =>
      setTaskClientNotes(boss, {
        taskId,
        expectedVersion: (await taskOf(taskId)).version,
        clientNotes,
      });
    await write("Second");
    expect(await both()).toEqual(["Second", "Second"]);
    await write(null);
    expect(await both()).toEqual([null, null]);
    // Notes alone do not show a task.
    expect(await getPortalTask(token, clientId, id, hidden)).toBeNull();
  });

  it("shortens long client notes in lists and keeps them whole on the task's page", async () => {
    const id = await addProject("Long notes");
    const exact = "x".repeat(PORTAL_NOTES_PREVIEW);
    const words = "a ".repeat(PORTAL_NOTES_PREVIEW / 2 - 10);
    const long = `${words}https://example.test/${"y".repeat(9_000 - words.length)}`;
    const parent = await addTask(id, "Parent", {
      ...SHOW,
      clientNotes: long,
    });
    const child = await addTask(id, "Child", {
      ...SHOW,
      parentTaskId: parent,
      clientNotes: long,
    });
    await addTask(id, "Exact", { ...SHOW, clientNotes: exact });

    // The address at the cut is left out, not shortened.
    const short = `${words.trim()} …`;
    expect(
      flat((await detail(id)).tasks!).map(([t]) => [t.name, t.clientNotes]),
    ).toEqual([
      ["Parent", short],
      ["Child", short],
      ["Exact", exact],
    ]);
    const { task } = await opened(id, parent);
    expect(task.clientNotes).toBe(long);
    expect(task.subtasks[0].clientNotes).toBe(short);
    expect((await opened(id, child)).task.clientNotes).toBe(long);
    expect((await taskOf(parent)).clientNotes).toBe(long);
  });

  it("stays readable in an archived project, internal tasks stay hidden", async () => {
    const id = await addProject("Old");
    const taskId = await addTask(id, "Was done", {
      ...SHOW,
      clientNotes: "Kept",
    });
    const internal = await addTask(id, "INTERNAL task", {});
    await completeTask(pool, taskId);
    await completeTask(pool, internal);
    await completeProject(pool, id);
    await archiveProject(pool, id);
    expect(await opened(id, taskId)).toMatchObject({
      project: { archived: true },
      task: {
        status: "completed",
        completedDate: companyToday(),
        clientNotes: "Kept",
      },
    });
    expect(await getPortalTask(token, clientId, id, internal)).toBeNull();
  });
});

describe("milestones", () => {
  it("shows visible ones with status and dates, and names them on tasks", async () => {
    const id = await addProject("Stages");
    const done = await addMilestone(id, "Design approved", {
      ...SHOW,
      dueDate: "2026-02-01",
    });
    await addMilestone(id, "Launch");
    await addMilestone(id, "INTERNAL stage", {});
    await addTask(id, "Draft", { ...SHOW, milestoneId: done });
    await setMilestoneStatus(pool, done, "completed");
    const p = await detail(id);
    expect(p.milestones).toEqual([
      {
        id: done,
        name: "Design approved",
        status: "completed",
        dueDate: "2026-02-01",
        completedDate: companyToday(),
      },
      {
        id: expect.any(String),
        name: "Launch",
        status: "open",
        dueDate: null,
        completedDate: null,
      },
    ]);
    expect(p.tasks![0].milestone).toBe("Design approved");
    expect(JSON.stringify(p)).not.toContain("INTERNAL");
  });
});

describe("progress", () => {
  const progress = async (projectId: string) => {
    const p = await detail(projectId);
    // The dashboard and the project page never disagree.
    expect((await list()).rows[0].progress).toEqual(p.progress);
    return p.progress;
  };
  const of = (done: number, total: number, cancelled = 0) => ({
    state: "progress",
    done,
    total,
    cancelled,
    percent: Math.floor((done * 100) / total),
  });

  it("counts visible tasks without a visible subtask", async () => {
    const id = await addProject("Counted");
    await completeTask(pool, await addTask(id, "INTERNAL done", {}));
    await addTask(id, "INTERNAL open", {});
    expect(await progress(id)).toEqual({ state: "empty" });

    // Only an internal subtask: the parent counts itself.
    const parent = await addTask(id, "Parent");
    await addTask(id, "INTERNAL child", { parentTaskId: parent });
    expect(await progress(id)).toEqual(of(0, 1));
    // A visible subtask counts instead of its parent, at every level.
    const child = await addTask(id, "Child", {
      ...SHOW,
      parentTaskId: parent,
    });
    const leaf = await addTask(id, "Leaf", { ...SHOW, parentTaskId: child });
    expect(await progress(id)).toEqual(of(0, 1));
    await completeTask(pool, leaf);
    expect(await progress(id)).toEqual(of(1, 1));
    // A visible subtask of an internal task counts as well.
    const hidden = await addTask(id, "INTERNAL parent", {});
    await addTask(id, "Below", { ...SHOW, parentTaskId: hidden });
    expect(await progress(id)).toEqual(of(1, 2));
  });

  it("leaves cancelled tasks out and counts them apart", async () => {
    const id = await addProject("Cancelled");
    await cancelTask(pool, await addTask(id, "Dropped"));
    expect(await progress(id)).toEqual({
      state: "all_cancelled",
      cancelled: 1,
    });
    await completeTask(pool, await addTask(id, "Done"));
    await addTask(id, "Open 1");
    await addTask(id, "Open 2");
    expect(await progress(id)).toEqual(of(1, 3, 1));
  });

  /** Progress of every shown task by name; null = no visible subtask. */
  const byTask = async (projectId: string) =>
    Object.fromEntries(
      flat((await detail(projectId)).tasks!).map(([t]) => [t.name, t.progress]),
    );

  it("of a task counts its visible subtasks at every level, once", async () => {
    const id = await addProject("Levels");
    const under = (name: string, parentTaskId: string, over = {}) =>
      addTask(id, name, { ...SHOW, parentTaskId, ...over });
    const a = await addTask(id, "A");
    await completeTask(pool, await under("A done", a));
    const open = await under("A open", a);
    await cancelTask(pool, await under("A dropped", a));
    const group = await under("A group", a);
    await completeTask(pool, await under("G done", group));
    const last = await under("G open", group);
    const hidden = await under("INTERNAL child", a, { visibility: "internal" });
    // Below an internal task: on its own at the top, not part of A.
    await under("Orphan", hidden);

    const names = await byTask(id);
    expect(names).toEqual({
      A: of(2, 4, 1),
      "A done": null,
      "A open": null,
      "A dropped": null,
      "A group": of(1, 2),
      "G done": null,
      "G open": null,
      Orphan: null,
    });
    // A (5 leaves, one cancelled) and Orphan: nothing is counted twice.
    expect(await progress(id)).toEqual(of(2, 5, 1));

    const subtasks = (await detail(id)).tasks!.find(
      (t) => t.name === "A",
    )!.subtasks;
    expect(subtasks.map((t) => [t.name, t.status, t.completedDate])).toEqual([
      ["A done", "completed", companyToday()],
      ["A open", "open", null],
      ["A dropped", "cancelled", null],
      ["A group", "open", null],
    ]);

    // All visible subtasks done: 100%, although an internal one is open.
    await completeTask(pool, open);
    await completeTask(pool, last);
    expect((await byTask(id)).A).toEqual(of(4, 4, 1));
  });

  it("of a task says nothing about internal subtasks", async () => {
    const id = await addProject("Quiet");
    const parent = await addTask(id, "Parent");
    const before = await detail(id);
    await addTask(id, "INTERNAL child", { parentTaskId: parent });
    expect(await detail(id)).toEqual(before);
    expect(before.tasks![0]).toMatchObject({ progress: null, subtasks: [] });
  });

  it("of a cancelled task still follows its subtasks, like the project", async () => {
    const id = await addProject("Stopped");
    const parent = await addTask(id, "Parent");
    const child = await addTask(id, "Child", {
      ...SHOW,
      parentTaskId: parent,
    });
    await cancelTask(pool, parent);
    expect((await byTask(id)).Parent).toEqual(of(0, 1));
    expect(await progress(id)).toEqual(of(0, 1));
    await cancelTask(pool, child);
    const all = { state: "all_cancelled", cancelled: 1 };
    expect((await byTask(id)).Parent).toEqual(all);
    expect(await progress(id)).toEqual(all);
  });

  it("stays readable in an archived project", async () => {
    const id = await addProject("Old");
    const parent = await addTask(id, "Parent");
    await completeTask(
      pool,
      await addTask(id, "Child", { ...SHOW, parentTaskId: parent }),
    );
    await completeTask(pool, parent);
    await completeProject(pool, id);
    await archiveProject(pool, id);
    expect((await detail(id)).archived).toBe(true);
    expect(await byTask(id)).toEqual({ Parent: of(1, 1), Child: null });
    expect(await progress(id)).toEqual(of(1, 1));
  });
});

describe("billable hours", () => {
  it("totals all billable time, and shows task hours for visible tasks only", async () => {
    const id = await addProject("Hours");
    const parent = await addTask(id, "Parent");
    const child = await addTask(id, "Child", {
      ...SHOW,
      parentTaskId: parent,
    });
    const hiddenChild = await addTask(id, "INTERNAL child", {
      parentTaskId: parent,
    });
    const hidden = await addTask(id, "INTERNAL task", {});
    await recordTime(boss, id, { minutes: 30, billable: 20 });
    for (const [taskId, minutes, billable] of [
      [parent, 60, 40],
      [child, 10, 10],
      [hiddenChild, 50, 5],
      [hidden, 100, 70],
    ] as const)
      await recordTime(boss, id, { taskId, minutes, billable });
    const { entryId } = await recordTime(boss, id, {
      taskId: parent,
      minutes: 90,
      billable: 90,
    });
    await voidEntry(boss, { entryId, expectedVersion: 1, reason: "Mistake" });

    const p = await detail(id);
    expect(p.billableMinutes).toBe(20 + 40 + 10 + 5 + 70);
    expect((await list()).rows[0].billableMinutes).toBe(145);
    // The internal subtask's time is in the project total only.
    expect(
      flat(p.tasks!).map(([t, depth]) => [t.name, t.billableMinutes, depth]),
    ).toEqual([
      ["Parent", 50, 0],
      ["Child", 10, 1],
    ]);
  });
});

describe("module switches", () => {
  it("leaves out what a module that is off would have given", async () => {
    const id = await addProject("Partly");
    const taskId = await addTask(id, "A task");
    await addMilestone(id, "A milestone");
    const turn = (moduleKey: string, enabled: boolean) =>
      setModuleEnabled(superAdmin, { moduleKey, enabled });

    await turn("timesheets", false);
    let p = await detail(id);
    expect(p.billableMinutes).toBeNull();
    expect(p.tasks![0].billableMinutes).toBeNull();
    expect((await opened(id, taskId)).task.billableMinutes).toBeNull();
    expect(p.progress).toMatchObject({ total: 1 });

    await turn("timesheets", true);
    await turn("tasks", false);
    p = await detail(id);
    expect([p.progress, p.tasks, p.milestones]).toEqual([null, null, null]);
    expect(await getPortalTask(token, clientId, id, taskId)).toBeNull();
    expect(p.billableMinutes).toBe(0);
  });
});
