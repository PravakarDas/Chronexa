// Project record scope (own / assigned / all), assignments, and client
// privacy: project viewers who cannot see a client learn nothing about it
// (DTO, search, filters, counts, sorting, board, audit). Synthetic data.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { employee } from "@/server/modules/access/schema";
import { listAuditEntries } from "@/server/modules/audit/service";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { listProjectActivity } from "@/server/modules/projects/activity-service";
import {
  addAssignment,
  assignableEmployees,
  removeAssignment,
} from "@/server/modules/projects/assignment-service";
import {
  getKanban,
  getProject,
  listProjects,
  projectFilterOptions,
  updateProject,
} from "@/server/modules/projects/project-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { deactivateEmployeeRow } from "../../clients/tests/helpers";
import {
  FULL,
  blob,
  employeeWith,
  makeClient,
  makeProject,
  withProjectScope,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let boss: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  boss = await employeeWith(FULL, "Boss");
});

const MISSING = "00000000-0000-4000-8000-000000000000";
const ids = async (actor: Parameters<typeof listProjects>[0]) =>
  (await listProjects(actor, { archive: "all" })).rows.map((r) => r.id).sort();

describe("record scope", () => {
  it("own: only projects the actor owns; everything else is NOT_FOUND", async () => {
    const own = await employeeWith(withProjectScope(FULL, "own"), "Own");
    const mine = await makeProject(own.actor);
    const other = await makeProject(boss.actor);
    expect(await ids(own.actor)).toEqual([mine.projectId]);
    for (const id of [other.projectId, MISSING]) {
      expect(await errorCode(getProject(own.actor, id))).toBe("NOT_FOUND");
      expect(
        await errorCode(
          updateProject(own.actor, {
            projectId: id,
            expectedVersion: 1,
            name: "X",
          }),
        ),
      ).toBe("NOT_FOUND");
    }
    // Being assigned does not widen Own scope.
    await addAssignment(boss.actor, {
      projectId: other.projectId,
      userId: own.user.id,
    });
    expect(await ids(own.actor)).toEqual([mine.projectId]);
  });

  it("assigned: owned plus currently assigned projects; removal ends access on the next request", async () => {
    const dev = await employeeWith(
      [
        ["projects.view", "assigned"],
        ["projects.view_activity", "assigned"],
      ],
      "Dev",
    );
    const p = await makeProject(boss.actor);
    await makeProject(boss.actor);
    expect(await ids(dev.actor)).toEqual([]);
    const { assignmentId } = await addAssignment(boss.actor, {
      projectId: p.projectId,
      userId: dev.user.id,
    });
    expect(await ids(dev.actor)).toEqual([p.projectId]);
    await getProject(dev.actor, p.projectId);
    await listProjectActivity(dev.actor, { projectId: p.projectId });

    await removeAssignment(boss.actor, {
      projectId: p.projectId,
      assignmentId,
    });
    expect(await ids(dev.actor)).toEqual([]);
    expect(await errorCode(getProject(dev.actor, p.projectId))).toBe(
      "NOT_FOUND",
    );
    expect(
      await errorCode(
        listProjectActivity(dev.actor, { projectId: p.projectId }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("deactivated employees have no access; reactivation restores access through current assignments", async () => {
    const dev = await employeeWith([["projects.view", "assigned"]], "Dev 2");
    const p = await makeProject(boss.actor);
    await addAssignment(boss.actor, {
      projectId: p.projectId,
      userId: dev.user.id,
    });
    await deactivateEmployeeRow(dev.user.id);
    const inactive = await actorOf(dev.user.id);
    expect(inactive.hasAccess).toBe(false);
    expect(await errorCode(listProjects(inactive))).not.toBe("OK");
    expect(await errorCode(getProject(inactive, p.projectId))).not.toBe("OK");

    await db
      .update(employee)
      .set({ status: "active", deactivatedAt: null })
      .where(eq(employee.userId, dev.user.id));
    expect(await ids(await actorOf(dev.user.id))).toEqual([p.projectId]);
  });

  it("assignments need projects.manage_assignments; the picker exposes id and name only", async () => {
    const viewer = await employeeWith([["projects.view", "all"]], "Viewer");
    const p = await makeProject(boss.actor);
    expect(
      await errorCode(
        addAssignment(viewer.actor, {
          projectId: p.projectId,
          userId: viewer.user.id,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(await errorCode(assignableEmployees(viewer.actor))).toBe(
      "FORBIDDEN",
    );
    const options = await assignableEmployees(boss.actor);
    expect(options.length).toBeGreaterThan(0);
    for (const o of options)
      expect(Object.keys(o).sort()).toEqual(["active", "label", "value"]);
    expect(blob(options)).not.toContain("@example.test");
  });

  it("assigning twice is refused; re-adding after removal starts a new period", async () => {
    const dev = await employeeWith([["projects.view", "assigned"]], "Dev 3");
    const p = await makeProject(boss.actor);
    const first = await addAssignment(boss.actor, {
      projectId: p.projectId,
      userId: dev.user.id,
    });
    expect(
      await errorCode(
        addAssignment(boss.actor, {
          projectId: p.projectId,
          userId: dev.user.id,
        }),
      ),
    ).toBe("CONFLICT");
    await removeAssignment(boss.actor, {
      projectId: p.projectId,
      assignmentId: first.assignmentId,
    });
    expect(
      await errorCode(
        removeAssignment(boss.actor, {
          projectId: p.projectId,
          assignmentId: first.assignmentId,
        }),
      ),
    ).toBe("CONFLICT");
    const second = await addAssignment(boss.actor, {
      projectId: p.projectId,
      userId: dev.user.id,
    });
    expect(second.assignmentId).not.toBe(first.assignmentId);
    const detail = await getProject(boss.actor, p.projectId);
    expect(
      detail.assignments.filter((a) => a.userId === dev.user.id),
    ).toHaveLength(2);
  });

  it("disabling the Projects module blocks everyone", async () => {
    const p = await makeProject(boss.actor);
    await setModuleEnabled(ctx.admin, {
      moduleKey: "projects",
      enabled: false,
    });
    const sa = await actorOf(ctx.users.superAdmin.id);
    expect(await errorCode(listProjects(sa))).toBe("MODULE_DISABLED");
    expect(await errorCode(getProject(sa, p.projectId))).toBe(
      "MODULE_DISABLED",
    );
    await setModuleEnabled(ctx.admin, { moduleKey: "projects", enabled: true });
  });
});

describe("client privacy for project viewers without client access", () => {
  async function setup() {
    const { clientId } = await makeClient(ctx.superAdmin, {
      name: "Zephyr Hidden Client",
    });
    const p = await makeProject(boss.actor, {
      clientId,
      name: "Visible Project",
    });
    // Project access at All, no clients.view.
    const viewer = await employeeWith(
      [
        ["projects.view", "all"],
        ["projects.view_activity", "all"],
        ["audit.view", "all"],
      ],
      "No Client Access",
    );
    return { clientId, projectId: p.projectId, viewer };
  }

  it("the project DTO, list rows and board cards carry no client", async () => {
    const { projectId, viewer } = await setup();
    const d = await getProject(viewer.actor, projectId);
    expect(d.client).toBeNull();
    expect(blob(d)).not.toContain("Zephyr");
    const list = await listProjects(viewer.actor);
    expect(list.rows[0].client).toBeNull();
    expect(blob(list)).not.toContain("Zephyr");
    expect(blob(await getKanban(viewer.actor))).not.toContain("Zephyr");
  });

  it("search, filters, counts and sorting reveal nothing about the client", async () => {
    const { clientId, viewer } = await setup();
    expect((await listProjects(viewer.actor, { search: "Zephyr" })).total).toBe(
      0,
    );
    expect((await listProjects(viewer.actor, { search: "CL-" })).total).toBe(0);
    expect((await listProjects(viewer.actor, { clientId })).total).toBe(0);
    expect(
      (await getKanban(viewer.actor, { clientId })).columns.reduce(
        (n, c) => n + c.total,
        0,
      ),
    ).toBe(0);
    const opts = await projectFilterOptions(viewer.actor);
    expect(opts.clients).toEqual([]);
    // Sorting by client works and treats hidden clients as "no client".
    expect((await listProjects(viewer.actor, { sort: "client" })).total).toBe(
      1,
    );
  });

  it("project activity and the global audit log contain only the client id", async () => {
    const { projectId, viewer } = await setup();
    expect(
      blob(await listProjectActivity(viewer.actor, { projectId })),
    ).not.toContain("Zephyr");
    expect(
      blob(await listAuditEntries(viewer.actor, { entityType: "project" })),
    ).not.toContain("Zephyr");
    // Client audit entries are hidden without clients.view.
    expect(
      (await listAuditEntries(viewer.actor, { entityType: "client" })).total,
    ).toBe(0);
  });

  it("a viewer with clients.view at Own sees only clients they own", async () => {
    const { projectId } = await setup();
    const ownClients = await employeeWith(
      [
        ["projects.view", "all"],
        ["clients.view", "own"],
      ],
      "Own Clients",
    );
    expect((await getProject(ownClients.actor, projectId)).client).toBeNull();
  });
});
