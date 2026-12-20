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
  PORTAL_PROJECT_PAGE_SIZE,
  getPortalProject,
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
const tree = async (projectId: string) =>
  (await detail(projectId)).tasks!.map((t) => [t.name, t.depth]);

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
          depth: 0,
          hasSubtasks: false,
          status: "open",
          startDate: "2026-01-05",
          dueDate: "2026-01-09",
          completedDate: null,
          milestone: null,
          billableMinutes: 45,
        },
      ],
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
  const refused = async (t: string | undefined, projectId: string) => {
    expect(await listPortalProjects(t, clientId)).toBeNull();
    expect(await getPortalProject(t, clientId, projectId)).toBeNull();
  };

  it("needs a live session", async () => {
    const id = await addProject("Mine");
    const expired = await insertExpired(portalSession, await identityId());
    for (const t of [undefined, "", "A".repeat(43), expired])
      await refused(t, id);
    await detail(id);
    await db.update(portalSession).set({ revokedAt: sql`now()` });
    await refused(token, id);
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
    await detail(id);
    await end();
    await refused(token, id);
  });

  it("is checked by the queries themselves, not only by revocation", async () => {
    const id = await addProject("Mine");
    const other = (await portalClient(boss)).clientId;
    // Straight in the table: no service ends the session, which stays good
    // for the other company.
    const set = (values: Partial<typeof client.$inferInsert>) =>
      db.update(client).set(values).where(eq(client.id, clientId));
    await set({ portalEnabled: false });
    await refused(token, id);
    await completeProject(pool, id);
    await set({
      status: "inactive",
      deactivatedAt: new Date(),
      archivedAt: new Date(),
    });
    await refused(token, id);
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
      p.tasks!.map((t) => [t.name, t.billableMinutes, t.hasSubtasks]),
    ).toEqual([
      ["Parent", 50, true],
      ["Child", 10, false],
    ]);
  });
});

describe("module switches", () => {
  it("leaves out what a module that is off would have given", async () => {
    const id = await addProject("Partly");
    await addTask(id, "A task");
    await addMilestone(id, "A milestone");
    const turn = (moduleKey: string, enabled: boolean) =>
      setModuleEnabled(superAdmin, { moduleKey, enabled });

    await turn("timesheets", false);
    let p = await detail(id);
    expect(p.billableMinutes).toBeNull();
    expect(p.tasks![0].billableMinutes).toBeNull();
    expect(p.progress).toMatchObject({ total: 1 });

    await turn("timesheets", true);
    await turn("tasks", false);
    p = await detail(id);
    expect([p.progress, p.tasks, p.milestones]).toEqual([null, null, null]);
    expect(p.billableMinutes).toBe(0);
  });
});
