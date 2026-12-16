// Task record scope (D2, C2): Own / Assigned / All, always intersected with
// the viewer's projects.view scope; revocation; module disabled; inactive
// employee; the repository lock helpers; milestone visibility; task and
// milestone entries in the global audit log. T3 has no task services yet,
// so records are written with plain SQL (helpers.ts) and visibility is read
// through the real authorization engine (authorize + scopeWhere) and the
// repository. Synthetic data only.
import { asc } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry } from "@/server/core/registry";
import type { Scope } from "@/server/core/registry/types";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { listAuditEntries } from "@/server/modules/audit/service";
import {
  CLOSED_PROJECT_MESSAGE,
  findMilestoneInScope,
  findTaskInScope,
  lockMilestoneForChange,
  lockProjectForTaskChange,
  lockTaskForChange,
} from "@/server/modules/tasks/repository";
import { task } from "@/server/modules/tasks/schema";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  deactivateEmployeeRow,
  employeeWith,
} from "../../clients/tests/helpers";
import {
  assignTask,
  completeProject,
  completeTask,
  insertMilestone,
  insertProject,
  insertTask,
  joinTeam,
  makeWorld,
  removeFromTeamSql,
  tx,
} from "./helpers";

const MISSING = "00000000-0000-4000-8000-000000000000";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let boss: string;
let clientId: string;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  ({ boss, clientId } = await makeWorld());
});

type Grants = [string, Scope | null][];

/** An employee with projects.view (or none) and tasks.view at the scopes. */
async function viewer(
  name: string,
  projects: Scope | null,
  tasks: Scope | null,
  extra: Grants = [],
) {
  const grants: Grants = [...extra];
  if (projects) grants.push(["projects.view", projects]);
  if (tasks) grants.push(["tasks.view", tasks]);
  const e = await employeeWith(grants, name);
  return { id: e.user.id, actor: e.actor };
}

/** Task ids visible to the actor through tasks.view (fresh actor). */
async function visible(actor: Actor): Promise<string[]> {
  const me = await actorOf(actor.userId);
  const grant = authorize(me, "tasks.view");
  const rows = await db
    .select({ id: task.id })
    .from(task)
    .where(scopeWhere(me, grant, appRegistry))
    .orderBy(asc(task.id));
  return rows.map((r) => r.id);
}

const sorted = (ids: string[]) => [...ids].sort();

/**
 * Two projects owned by `boss`:
 *   p1: t1 (boss), plus whatever the test adds;
 *   p2: t2, t3 (boss).
 */
async function world() {
  const p1 = await insertProject(pool, clientId, boss);
  const p2 = await insertProject(pool, clientId, boss);
  const t1 = await insertTask(pool, p1, boss);
  const t2 = await insertTask(pool, p2, boss);
  const t3 = await insertTask(pool, p2, boss);
  return { p1, p2, t1, t2, t3 };
}

describe("tasks.view scopes", () => {
  it("Own: only tasks the employee owns, in projects they can see", async () => {
    const w = await world();
    const me = await viewer("Own Viewer", "all", "own");
    await joinTeam(pool, w.p1, me.id);
    const mine = await insertTask(pool, w.p1, me.id);
    expect(await visible(me.actor)).toEqual([mine]);
  });

  it("Assigned: own tasks, tasks assigned to them and every task of their projects", async () => {
    const w = await world();
    const me = await viewer("Assigned Viewer", "all", "assigned");
    // On the team of p2: every p2 task, but nothing of p1.
    await joinTeam(pool, w.p2, me.id);
    await assignTask(pool, w.t2, me.id);
    expect(await visible(me.actor)).toEqual(sorted([w.t2, w.t3]));

    // Owning a project counts too.
    const own = await insertProject(pool, clientId, me.id);
    const t = await insertTask(pool, own, me.id);
    expect(await visible(me.actor)).toEqual(sorted([w.t2, w.t3, t]));
  });

  it("All: every task, but only in projects inside the projects.view scope", async () => {
    const w = await world();
    const everything = await viewer("All All", "all", "all");
    expect(await visible(everything.actor)).toEqual(sorted([w.t1, w.t2, w.t3]));

    // tasks.view All with projects.view Own: only tasks of owned projects.
    const ownProjects = await viewer("All Own", "own", "all");
    const mine = await insertProject(pool, clientId, ownProjects.id);
    const t = await insertTask(pool, mine, ownProjects.id);
    expect(await visible(ownProjects.actor)).toEqual([t]);

    // tasks.view All with projects.view Assigned: team projects too.
    const team = await viewer("All Assigned", "assigned", "all");
    await joinTeam(pool, w.p1, team.id);
    expect(await visible(team.actor)).toEqual([w.t1]);
  });

  it("a task the employee owns is invisible when its project is outside their projects.view scope", async () => {
    const w = await world();
    // Owns a task in p1 (as a team member) but sees only owned projects.
    const me = await viewer("Own Own", "own", "own");
    await joinTeam(pool, w.p1, me.id);
    await insertTask(pool, w.p1, me.id);
    expect(await visible(me.actor)).toEqual([]);
  });

  it("without projects.view no task is visible, whatever the tasks.view scope", async () => {
    await world();
    for (const s of ["own", "assigned", "all"] as const) {
      const me = await viewer(`No Projects ${s}`, null, s);
      expect(await visible(me.actor), s).toEqual([]);
    }
  });

  it("Super Admin sees every task", async () => {
    const w = await world();
    expect(await visible(ctx.superAdmin)).toEqual(sorted([w.t1, w.t2, w.t3]));
  });

  it("view_activity uses the same scope rules", async () => {
    const w = await world();
    const me = await viewer("Activity", "own", "all", [
      ["tasks.view_activity", "all"],
    ]);
    const mine = await insertProject(pool, clientId, me.id);
    const t = await insertTask(pool, mine, me.id);
    const fresh = await actorOf(me.id);
    const grant = authorize(fresh, "tasks.view_activity");
    const rows = await db
      .select({ id: task.id })
      .from(task)
      .where(scopeWhere(fresh, grant, appRegistry));
    expect(rows.map((r) => r.id)).toEqual([t]);
    expect(rows.map((r) => r.id)).not.toContain(w.t1);
  });
});

describe("revocation", () => {
  it("leaving the team removes the project's tasks on the next read", async () => {
    const w = await world();
    const me = await viewer("Leaver", "all", "assigned");
    await joinTeam(pool, w.p2, me.id);
    await assignTask(pool, w.t2, me.id);
    expect(await visible(me.actor)).toEqual(sorted([w.t2, w.t3]));

    expect(await tx((c) => removeFromTeamSql(c, w.p2, me.id, boss))).toBeNull();
    expect(await visible(me.actor)).toEqual([]);
  });

  it("with projects.view at Assigned, leaving the team also hides owned tasks there", async () => {
    const w = await world();
    const me = await viewer("Assigned Owner", "assigned", "own");
    await joinTeam(pool, w.p1, me.id);
    const t = await insertTask(pool, w.p1, me.id);
    expect(await visible(me.actor)).toEqual([t]);
    // The removal passes the open task to the project owner; a completed
    // task keeps its owner and is hidden with the project.
    const done = await insertTask(pool, w.p1, me.id);
    await completeTask(pool, done);
    expect(await tx((c) => removeFromTeamSql(c, w.p1, me.id, boss))).toBeNull();
    expect(await visible(me.actor)).toEqual([]);
  });

  it("disabling Tasks, or Projects (a dependency), blocks every task read", async () => {
    await world();
    await setModuleEnabled(ctx.admin, { moduleKey: "tasks", enabled: false });
    let sa = await actorOf(ctx.users.superAdmin.id);
    expect(await errorCode(visible(sa))).toBe("MODULE_DISABLED");
    // Projects itself still works.
    expect(() => authorize(sa, "projects.view")).not.toThrow();
    await setModuleEnabled(ctx.admin, { moduleKey: "tasks", enabled: true });

    await setModuleEnabled(ctx.admin, {
      moduleKey: "projects",
      enabled: false,
    });
    sa = await actorOf(ctx.users.superAdmin.id);
    expect(await errorCode(visible(sa))).toBe("MODULE_DISABLED");
  });

  it("an inactive employee has no access", async () => {
    await world();
    const me = await viewer("Inactive", "all", "all");
    await deactivateEmployeeRow(me.id);
    expect(await errorCode(visible(me.actor))).toBe("NO_ACCESS");
  });
});

describe("repository lookups and locks", () => {
  it("findTaskInScope: out-of-scope and missing tasks are both not found", async () => {
    const w = await world();
    const me = await viewer("Own Finder", "all", "own");
    await joinTeam(pool, w.p1, me.id);
    const mine = await insertTask(pool, w.p1, me.id);
    const fresh = await actorOf(me.id);
    const grant = authorize(fresh, "tasks.view");
    expect(
      (await findTaskInScope(db, fresh, grant, mine, appRegistry))?.id,
    ).toBe(mine);
    for (const id of [w.t1, MISSING]) {
      expect(
        await findTaskInScope(db, fresh, grant, id, appRegistry),
      ).toBeUndefined();
    }
  });

  it("lockTaskForChange authorises, finds in scope, checks the version and the project state", async () => {
    const w = await world();
    const me = await viewer("Changer", "all", "own", [["tasks.update", null]]);
    await joinTeam(pool, w.p1, me.id);
    const mine = await insertTask(pool, w.p1, me.id);
    const lock = (id: string, keys: string[], expectedVersion?: number) =>
      db.transaction((t) =>
        lockTaskForChange(t, me.actor, keys, id, appRegistry, {
          expectedVersion,
        }),
      );

    const ok = await lock(mine, ["tasks.update"], 1);
    expect(ok.target.id).toBe(mine);
    expect(ok.project.id).toBe(w.p1);
    expect(await errorCode(lock(mine, ["tasks.update"], 2))).toBe("CONFLICT");
    expect(await errorCode(lock(w.t1, ["tasks.update"]))).toBe("NOT_FOUND");
    expect(await errorCode(lock(MISSING, ["tasks.update"]))).toBe("NOT_FOUND");
    expect(await errorCode(lock(mine, ["tasks.assign"]))).toBe("FORBIDDEN");

    // A completed project makes its tasks read-only.
    await completeTask(pool, mine);
    await completeTask(pool, w.t1);
    await completeProject(pool, w.p1);
    const closed = await errorCode(lock(mine, ["tasks.update"]));
    expect(closed).toBe("CONFLICT");
    const err = await db
      .transaction((t) =>
        lockTaskForChange(t, me.actor, ["tasks.update"], mine, appRegistry),
      )
      .catch((e: Error) => e);
    expect((err as Error).message).toBe(CLOSED_PROJECT_MESSAGE);
    // Unless the caller allows it (reads of closed projects, reopening).
    const allowed = await db.transaction((t) =>
      lockTaskForChange(t, me.actor, ["tasks.update"], mine, appRegistry, {
        allowClosedProject: true,
      }),
    );
    expect(allowed.target.id).toBe(mine);
  });

  it("lockProjectForTaskChange needs the project inside projects.view", async () => {
    const w = await world();
    const me = await viewer("Creator", "own", "all", [["tasks.create", null]]);
    const mine = await insertProject(pool, clientId, me.id);
    const lock = (projectId: string) =>
      db.transaction((t) =>
        lockProjectForTaskChange(
          t,
          me.actor,
          ["tasks.create"],
          projectId,
          appRegistry,
        ),
      );
    expect((await lock(mine)).project.id).toBe(mine);
    expect(await errorCode(lock(w.p1))).toBe("NOT_FOUND");
    expect(await errorCode(lock(MISSING))).toBe("NOT_FOUND");
  });
});

describe("milestones", () => {
  it("are visible to tasks.view holders (any scope) in visible projects only", async () => {
    const w = await world();
    const m1 = await insertMilestone(pool, w.p1);
    const me = await viewer("Milestone Viewer", "own", "own", [
      ["tasks.manage_milestones", null],
    ]);
    const mine = await insertProject(pool, clientId, me.id);
    const m2 = await insertMilestone(pool, mine);
    const fresh = await actorOf(me.id);
    expect((await findMilestoneInScope(db, fresh, m2, appRegistry))?.id).toBe(
      m2,
    );
    expect(
      await findMilestoneInScope(db, fresh, m1, appRegistry),
    ).toBeUndefined();

    const lock = (id: string) =>
      db.transaction((t) =>
        lockMilestoneForChange(
          t,
          me.actor,
          ["tasks.manage_milestones"],
          id,
          appRegistry,
          { expectedVersion: 1 },
        ),
      );
    expect((await lock(m2)).target.id).toBe(m2);
    expect(await errorCode(lock(m1))).toBe("NOT_FOUND");

    // Without tasks.view, the lock helper refuses before looking.
    const projectsOnly = await viewer("Projects Only", "all", null);
    expect(
      await errorCode(
        db.transaction((t) =>
          lockMilestoneForChange(t, projectsOnly.actor, [], m1, appRegistry),
        ),
      ),
    ).toBe("FORBIDDEN");
  });
});

describe("task and milestone entries in the global audit log", () => {
  async function audit(entityType: string, entityId: string, after: object) {
    await writeAudit(db, {
      actorUserId: boss,
      actorType: "employee",
      action: `${entityType}.updated`,
      entityType,
      entityId,
      after: after as Record<string, unknown>,
    });
  }

  async function seen(actor: Actor, entityType: string) {
    const fresh = await actorOf(actor.userId);
    return (await listAuditEntries(fresh, { entityType })).rows;
  }

  it("task entries follow the task scope, project scope included", async () => {
    const w = await world();
    for (const t of [w.t1, w.t2]) await audit("task", t, { name: "Renamed" });
    const reader = await viewer("Own Projects Reader", "own", "all", [
      ["audit.view", "all"],
    ]);
    const mine = await insertProject(pool, clientId, reader.id);
    const t = await insertTask(pool, mine, reader.id);
    await audit("task", t, { name: "Renamed" });

    expect((await seen(reader.actor, "task")).map((e) => e.entityId)).toEqual([
      t,
    ]);
    const everything = await viewer("All Reader", "all", "all", [
      ["audit.view", "all"],
    ]);
    expect(
      sorted(
        (await seen(everything.actor, "task")).map((e) => e.entityId ?? ""),
      ),
    ).toEqual(sorted([w.t1, w.t2, t]));
    // audit.view alone shows no task entry.
    const auditOnly = await viewer("Audit Only", "all", null, [
      ["audit.view", "all"],
    ]);
    expect(await seen(auditOnly.actor, "task")).toEqual([]);
  });

  it("milestone entries need tasks.view and a visible project", async () => {
    const w = await world();
    const m1 = await insertMilestone(pool, w.p1);
    await audit("milestone", m1, { name: "Renamed" });
    const reader = await viewer("Milestone Reader", "own", "own", [
      ["audit.view", "all"],
    ]);
    const mine = await insertProject(pool, clientId, reader.id);
    const m2 = await insertMilestone(pool, mine);
    await audit("milestone", m2, { name: "Renamed" });
    expect(
      (await seen(reader.actor, "milestone")).map((e) => e.entityId),
    ).toEqual([m2]);
    const noTasks = await viewer("No Tasks Reader", "all", null, [
      ["audit.view", "all"],
    ]);
    expect(await seen(noTasks.actor, "milestone")).toEqual([]);
  });

  it("project ids of invisible projects and description text are removed from payloads", async () => {
    const w = await world();
    const reader = await viewer("Payload Reader", "own", "all", [
      ["audit.view", "all"],
    ]);
    const mine = await insertProject(pool, clientId, reader.id);
    const t = await insertTask(pool, mine, reader.id);
    await audit("task", t, {
      projectId: mine,
      description: "Synthetic description text",
    });
    // A legacy-shaped entry naming a project the reader cannot see.
    await writeAudit(db, {
      actorUserId: boss,
      actorType: "employee",
      action: "task.updated",
      entityType: "task",
      entityId: t,
      before: { projectId: w.p1 },
      after: { projectId: mine },
    });
    const rows = await seen(reader.actor, "task");
    expect(rows).toHaveLength(2);
    const text = JSON.stringify(rows);
    expect(text).not.toContain("Synthetic description text");
    const legacy = rows.find((r) => r.before !== null)!;
    expect(legacy.before).not.toHaveProperty("projectId");
    expect(legacy.after).toMatchObject({ projectId: mine });
    const first = rows.find((r) => r.before === null)!;
    expect(first.after).toMatchObject({ projectId: mine });
    expect(first.after).not.toHaveProperty("description");
  });
});
