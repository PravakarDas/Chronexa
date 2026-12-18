// Searchable, paginated pickers and list filters of the timesheet pages
// (TS6): one page at a time with `hasMore` (no fixed caps, nothing hidden
// is listed or counted), tasks of the chosen visible project only, the
// employees time can be recorded for (eligibility kept), filter labels that
// never name a hidden record, and the client and mode filters of the entry
// list. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { listEntries } from "@/server/modules/timesheets/entry-service";
import { PICKER_PAGE_SIZE } from "@/server/modules/timesheets/constants";
import {
  searchTimeClients,
  searchTimeEmployees,
  searchTimeProjects,
  searchTimeTasks,
  timeEntryFormContext,
  timeFilterLabels,
} from "@/server/modules/timesheets/options-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  archiveProject,
  completeProject,
  insertTask,
} from "../../tasks/tests/helpers";
import {
  BILLING_EDIT,
  BILLING_READ,
  SELF_SERVICE,
  TIME_BOSS,
  daysAgo,
  employeeWith,
  makeClient,
  makeProject,
  recordSessions,
  recordTime,
  teamMember,
  timeAt,
  timeWorld,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let w: Awaited<ReturnType<typeof timeWorld>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  w = await timeWorld();
});

afterEach(async () => {
  await releaseConnections();
});

describe("project picker", () => {
  it("pages through every visible project (no fixed cap) and searches by name or code", async () => {
    const extra = PICKER_PAGE_SIZE + 4;
    for (let i = 0; i < extra; i += 1)
      await makeProject(w.boss.actor, { name: `Paged Project ${i}` });
    const total = extra + 1; // + the world's project
    const p1 = await searchTimeProjects(w.boss.actor, { page: 1 });
    const p2 = await searchTimeProjects(w.boss.actor, { page: 2 });
    expect(p1.rows).toHaveLength(PICKER_PAGE_SIZE);
    expect(p1.hasMore).toBe(true);
    expect(p2.rows).toHaveLength(total - PICKER_PAGE_SIZE);
    expect(p2.hasMore).toBe(false);
    const seen = new Set([...p1.rows, ...p2.rows].map((r) => r.id));
    expect(seen.size).toBe(total);

    const found = await searchTimeProjects(w.boss.actor, {
      q: "Paged Project 7",
    });
    expect(found.rows.map((r) => r.name)).toEqual(["Paged Project 7"]);
    // LIKE wildcards are literal.
    expect((await searchTimeProjects(w.boss.actor, { q: "%" })).rows).toEqual(
      [],
    );
  });

  it("lists only projects in the viewer's project scope, and nothing hidden is counted", async () => {
    const member = await teamMember(w.projectId, SELF_SERVICE, "Member");
    const hidden = await makeProject(w.boss.actor, {
      name: "Hidden From Member",
    });
    const r = await searchTimeProjects(member.actor, {});
    expect(r.rows.map((x) => x.id)).toEqual([w.projectId]);
    expect(r.hasMore).toBe(false);
    expect(
      (await searchTimeProjects(member.actor, { q: "Hidden" })).rows,
    ).toEqual([]);
    expect(r.rows.map((x) => x.id)).not.toContain(hidden.projectId);
  });

  it("entry purpose excludes archived projects; filter purpose keeps them", async () => {
    const old = await makeProject(w.boss.actor, { name: "Archived Project" });
    await completeProject(pool, old.projectId);
    await archiveProject(pool, old.projectId);
    const entry = await searchTimeProjects(w.boss.actor, { purpose: "entry" });
    const filter = await searchTimeProjects(w.boss.actor, {
      purpose: "filter",
    });
    expect(entry.rows.map((r) => r.id)).not.toContain(old.projectId);
    expect(filter.rows.map((r) => r.id)).toContain(old.projectId);
  });

  it("needs timesheets.view and validates input", async () => {
    expect(await errorCode(searchTimeProjects(ctx.developer, {}))).toBe(
      "FORBIDDEN",
    );
    expect(await errorCode(searchTimeProjects(w.boss.actor, { page: 0 }))).toBe(
      "VALIDATION",
    );
    expect(
      await errorCode(searchTimeProjects(w.boss.actor, { q: "x".repeat(101) })),
    ).toBe("VALIDATION");
  });
});

describe("task picker", () => {
  it("lists visible tasks of the chosen project only, paginated", async () => {
    const other = await makeProject(w.boss.actor);
    for (let i = 0; i < PICKER_PAGE_SIZE + 1; i += 1) {
      await insertTask(pool, w.projectId, w.boss.user.id, {
        name: `Task ${String(i).padStart(2, "0")}`,
      });
    }
    const foreign = await insertTask(pool, other.projectId, w.boss.user.id, {
      name: "Other Project Task",
    });
    const p1 = await searchTimeTasks(w.boss.actor, { projectId: w.projectId });
    const p2 = await searchTimeTasks(w.boss.actor, {
      projectId: w.projectId,
      page: 2,
    });
    expect(p1.hasMore).toBe(true);
    expect(p1.rows.length + p2.rows.length).toBe(PICKER_PAGE_SIZE + 1);
    expect([...p1.rows, ...p2.rows].map((r) => r.id)).not.toContain(foreign);
  });

  it("a hidden project is NOT_FOUND; tasks.view Own lists only owned tasks", async () => {
    const hidden = await makeProject(w.boss.actor);
    const member = await teamMember(
      w.projectId,
      [
        ...SELF_SERVICE.filter(([k]) => k !== "tasks.view"),
        ["tasks.view", "own"],
      ],
      "Own Tasks",
    );
    const mine = await insertTask(pool, w.projectId, member.user.id, {
      name: "Mine",
    });
    await insertTask(pool, w.projectId, w.boss.user.id, { name: "Not Mine" });
    expect(
      await errorCode(
        searchTimeTasks(member.actor, { projectId: hidden.projectId }),
      ),
    ).toBe("NOT_FOUND");
    const r = await searchTimeTasks(member.actor, { projectId: w.projectId });
    expect(r.rows.map((x) => x.id)).toEqual([mine]);
  });

  it("with the Tasks module off, the picker is empty (project-level time still works)", async () => {
    await insertTask(pool, w.projectId, w.boss.user.id);
    await setModuleEnabled(ctx.superAdmin, {
      moduleKey: "tasks",
      enabled: false,
    });
    try {
      const boss = await actorOf(w.boss.user.id);
      expect(
        (await searchTimeTasks(boss, { projectId: w.projectId })).rows,
      ).toEqual([]);
      const ctxNoTasks = await timeEntryFormContext(boss, {
        projectId: w.projectId,
      });
      expect(ctxNoTasks.tasksAvailable).toBe(false);
      expect((await recordTime(boss, w.projectId)).entryId).toBeTruthy();
    } finally {
      await setModuleEnabled(ctx.superAdmin, {
        moduleKey: "tasks",
        enabled: true,
      });
    }
  });
});

describe("employee picker", () => {
  it("Own create: only yourself, whatever the search", async () => {
    const member = await teamMember(w.projectId, SELF_SERVICE, "Self Only");
    await teamMember(w.projectId, SELF_SERVICE, "Colleague");
    const r = await searchTimeEmployees(member.actor, {
      projectId: w.projectId,
      workDate: daysAgo(1),
    });
    expect(r.rows.map((x) => x.userId)).toEqual([member.user.id]);
    expect(
      (
        await searchTimeEmployees(member.actor, {
          projectId: w.projectId,
          q: "Colleague",
        })
      ).rows,
    ).toEqual([]);
  });

  it("All create: the owner and current team members (eligible), not outsiders", async () => {
    const teammate = await teamMember(w.projectId, SELF_SERVICE, "Teammate");
    const outsider = await employeeWith(SELF_SERVICE, "Outsider");
    const r = await searchTimeEmployees(w.boss.actor, {
      projectId: w.projectId,
      workDate: daysAgo(1),
    });
    const ids = r.rows.map((x) => x.userId);
    expect(ids).toContain(teammate.user.id);
    expect(ids).toContain(w.boss.user.id);
    expect(ids).not.toContain(outsider.user.id);
  });

  it("entry purpose needs a project; filter purpose lists only employees with visible entries", async () => {
    expect(
      await errorCode(searchTimeEmployees(w.boss.actor, { purpose: "entry" })),
    ).toBe("VALIDATION");
    const a = await teamMember(w.projectId, SELF_SERVICE, "Has Entries");
    await teamMember(w.projectId, SELF_SERVICE, "No Entries");
    await recordTime(a.actor, w.projectId);
    const boss = await searchTimeEmployees(w.boss.actor, { purpose: "filter" });
    // Fixture names carry a unique suffix (createUser): compare id and stored name.
    expect(boss.rows.map((r) => ({ userId: r.userId, name: r.name }))).toEqual([
      { userId: a.user.id, name: a.user.name },
    ]);
    // An Own viewer sees only their own name among entry authors.
    const other = await teamMember(w.projectId, SELF_SERVICE, "Other Viewer");
    await recordTime(other.actor, w.projectId);
    const own = await searchTimeEmployees(other.actor, { purpose: "filter" });
    expect(own.rows.map((r) => r.userId)).toEqual([other.user.id]);
  });
});

describe("client picker", () => {
  it("is empty without clients.view and lists visible clients with it", async () => {
    const member = await teamMember(w.projectId, SELF_SERVICE, "No Clients");
    expect((await searchTimeClients(member.actor, {})).rows).toEqual([]);
    const r = await searchTimeClients(w.boss.actor, {});
    expect(r.rows.map((x) => x.id)).toContain(w.clientId);
  });
});

describe("form context", () => {
  it("shows the project billing default only with billing Read, and who time can be recorded for", async () => {
    const plain = await teamMember(w.projectId, SELF_SERVICE, "Plain");
    const reader = await teamMember(
      w.projectId,
      [...SELF_SERVICE, ...BILLING_READ],
      "Reader",
    );
    const editor = await teamMember(
      w.projectId,
      [...SELF_SERVICE, ...BILLING_EDIT],
      "Editor",
    );
    const c1 = await timeEntryFormContext(plain.actor, {
      projectId: w.projectId,
    });
    expect(c1.billing).toEqual({ canEdit: false });
    expect(c1.recordForOthers).toBe(false);
    expect(
      (await timeEntryFormContext(reader.actor, { projectId: w.projectId }))
        .billing.defaultBillable,
    ).toBe(true);
    expect(
      (await timeEntryFormContext(editor.actor, { projectId: w.projectId }))
        .billing.canEdit,
    ).toBe(true);
    expect(
      (await timeEntryFormContext(w.boss.actor, { projectId: w.projectId }))
        .recordForOthers,
    ).toBe(true);
    const hidden = await makeProject(w.boss.actor);
    expect(
      await errorCode(
        timeEntryFormContext(plain.actor, { projectId: hidden.projectId }),
      ),
    ).toBe("NOT_FOUND");
  });
});

describe("filter labels never name a hidden record", () => {
  it("returns labels only for records the viewer could pick", async () => {
    const member = await teamMember(w.projectId, SELF_SERVICE, "Label Viewer");
    const hidden = await makeProject(w.boss.actor, {
      name: "Secret Project Label",
    });
    const hiddenTask = await insertTask(
      pool,
      hidden.projectId,
      w.boss.user.id,
      { name: "Secret Task" },
    );
    const stranger = await employeeWith(TIME_BOSS, "Stranger Name");
    const l = await timeFilterLabels(member.actor, {
      projectId: hidden.projectId,
      taskId: hiddenTask,
      clientId: hidden.clientId,
      employeeUserId: stranger.user.id,
    });
    expect(l).toEqual({
      employee: null,
      client: null,
      project: null,
      task: null,
      taskProjectId: null,
    });
    const boss = await timeFilterLabels(w.boss.actor, {
      projectId: hidden.projectId,
      taskId: hiddenTask,
    });
    expect(boss.project).toContain("Secret Project Label");
    expect(boss.taskProjectId).toBe(hidden.projectId);
  });
});

describe("entry list filters", () => {
  it("client filter: a hidden client is NOT_FOUND; entries of hidden projects of a visible client are not matched", async () => {
    const viewer = await employeeWith(
      [
        ["projects.view", "assigned"],
        ["clients.view", "all"],
        ...timeAt("own"),
      ],
      "Own Viewer",
    );
    const { clientId } = await makeClient(w.boss.actor);
    const shared = await makeProject(w.boss.actor, { clientId });
    const left = await makeProject(w.boss.actor, { clientId });
    await pool.query(
      "insert into project_assignment (project_id, user_id) values ($1, $2), ($3, $2)",
      [shared.projectId, viewer.user.id, left.projectId],
    );
    const visibleEntry = await recordTime(viewer.actor, shared.projectId);
    const ownHistorical = await recordTime(viewer.actor, left.projectId);
    // The viewer leaves the second project: their entry there stays visible
    // (own-entry exception) but its project is restricted.
    await pool.query(
      "update project_assignment set removed_at = now() where project_id = $1 and user_id = $2",
      [left.projectId, viewer.user.id],
    );
    const all = await listEntries(viewer.actor, {});
    expect(all.rows.map((r) => r.id).sort()).toEqual(
      [visibleEntry.entryId, ownHistorical.entryId].sort(),
    );
    const byClient = await listEntries(viewer.actor, { clientId });
    expect(byClient.rows.map((r) => r.id)).toEqual([visibleEntry.entryId]);

    const noClients = await teamMember(
      w.projectId,
      SELF_SERVICE,
      "No Client Access",
    );
    expect(
      await errorCode(listEntries(noClients.actor, { clientId: w.clientId })),
    ).toBe("NOT_FOUND");
  });

  it("mode filter", async () => {
    const d = await recordTime(w.boss.actor, w.projectId, {
      workDate: daysAgo(2),
    });
    const s = await recordSessions(
      w.boss.actor,
      w.projectId,
      [{ start: "09:00", end: "10:00" }],
      {
        workDate: daysAgo(2),
      },
    );
    expect(
      (await listEntries(w.boss.actor, { mode: "duration" })).rows.map(
        (r) => r.id,
      ),
    ).toEqual([d.entryId]);
    expect(
      (await listEntries(w.boss.actor, { mode: "sessions" })).rows.map(
        (r) => r.id,
      ),
    ).toEqual([s.entryId]);
    expect(await errorCode(listEntries(w.boss.actor, { mode: "timer" }))).toBe(
      "VALIDATION",
    );
  });
});
