// Project creation, editing, list, Kanban and form options. Synthetic data.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { AppError } from "@/server/core/authz/errors";
import {
  archiveClient,
  deactivateClient,
  updateClient,
} from "@/server/modules/clients/client-service";
import {
  createProject,
  getKanban,
  getProject,
  listProjects,
  projectFormOptions,
  updateProject,
} from "@/server/modules/projects/project-service";
import { projectZohoApplication } from "@/server/modules/projects/schema";
import { setReferenceItemActive } from "@/server/modules/reference-data/service";
import { referenceItem } from "@/server/modules/reference-data/schema";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { archiveProject } from "@/server/modules/projects/lifecycle-service";
import {
  deactivateEmployeeRow,
  makeMarketplace,
} from "../../clients/tests/helpers";
import {
  FULL,
  employeeWith,
  makeClient,
  makeProject,
  makeZohoApp,
  moveTo,
  projectAudit,
  projectRow,
  statusByLabel,
  withProjectScope,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

async function setItemActive(id: string, active: boolean) {
  const [r] = await db
    .select()
    .from(referenceItem)
    .where(eq(referenceItem.id, id));
  await setReferenceItemActive(ctx.superAdmin, {
    id,
    expectedVersion: r.version,
    active,
  });
}

describe("create", () => {
  it("gets the next code, the default status, the actor as owner and one audit entry", async () => {
    const me = await employeeWith(FULL, "Creator");
    const { clientId } = await makeClient(me.actor);
    const a = await createProject(me.actor, {
      clientId,
      name: "Website rebuild",
    });
    const b = await createProject(me.actor, { clientId, name: "CRM setup" });
    expect(a.code).toMatch(/^PRJ-\d{5,}$/);
    const n = (c: string) => Number(c.slice(4));
    expect(n(b.code)).toBe(n(a.code) + 1);

    const r = await projectRow(a.projectId);
    const def = await statusByLabel("Not Started");
    expect(r.statusId).toBe(def.id);
    expect(r.statusCategory).toBe("open");
    expect(r.ownerUserId).toBe(me.user.id);
    expect(r.priority).toBe("medium");
    expect(r.version).toBe(1);

    const audit = await projectAudit(a.projectId);
    expect(audit.map((x) => x.action)).toEqual(["project.created"]);
  });

  it("never puts description or note text in the audit log", async () => {
    const me = await employeeWith(FULL);
    const { projectId } = await makeProject(me.actor, {
      description: "SECRET-DESCRIPTION",
      clientNotes: "SECRET-CLIENT-NOTE",
      internalNotes: "SECRET-INTERNAL-NOTE",
    });
    const [entry] = await projectAudit(projectId);
    const text = JSON.stringify(entry);
    expect(text).not.toContain("SECRET-");
    expect(entry.after).toMatchObject({
      descriptionChanged: true,
      clientNotesChanged: true,
      internalNotesChanged: true,
    });
  });

  it("needs an active, non-archived client the actor can see", async () => {
    const me = await employeeWith(FULL);
    const inactive = await makeClient(me.actor);
    await deactivateClient(me.actor, {
      clientId: inactive.clientId,
      expectedVersion: 1,
    });
    expect(
      await errorCode(
        createProject(me.actor, { clientId: inactive.clientId, name: "X" }),
      ),
    ).toBe("CONFLICT");

    const archived = await makeClient(me.actor);
    await deactivateClient(me.actor, {
      clientId: archived.clientId,
      expectedVersion: 1,
    });
    await archiveClient(me.actor, {
      clientId: archived.clientId,
      expectedVersion: 2,
    });
    expect(
      await errorCode(
        createProject(me.actor, { clientId: archived.clientId, name: "X" }),
      ),
    ).toBe("CONFLICT");

    // A client outside the actor's clients.view scope is NOT_FOUND.
    const ownOnly = await employeeWith([
      ...withProjectScope(FULL, "all").filter(([k]) => k !== "clients.view"),
      ["clients.view", "own"],
    ]);
    const other = await makeClient(ctx.superAdmin);
    expect(
      await errorCode(
        createProject(ownOnly.actor, { clientId: other.clientId, name: "X" }),
      ),
    ).toBe("NOT_FOUND");

    // Without clients.view at all, no client can be chosen.
    const noClients = await employeeWith(
      FULL.filter(([k]) => !k.startsWith("clients.")),
    );
    expect(
      await errorCode(
        createProject(noClients.actor, { clientId: other.clientId, name: "X" }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("choosing another owner needs projects.view at All and an active employee", async () => {
    const all = await employeeWith(FULL);
    const assigned = await employeeWith(withProjectScope(FULL, "assigned"));
    const other = await employeeWith([["projects.view", "own"]], "Other Owner");
    const { clientId } = await makeClient(all.actor);

    const r = await createProject(all.actor, {
      clientId,
      name: "Owned by other",
      ownerUserId: other.user.id,
    });
    expect((await projectRow(r.projectId)).ownerUserId).toBe(other.user.id);

    expect(
      await errorCode(
        createProject(assigned.actor, {
          clientId,
          name: "Nope",
          ownerUserId: other.user.id,
        }),
      ),
    ).toBe("FORBIDDEN");

    const inactive = await employeeWith([["projects.view", "own"]], "Inactive");
    await deactivateEmployeeRow(inactive.user.id);
    expect(
      await errorCode(
        createProject(all.actor, {
          clientId,
          name: "Nope 2",
          ownerUserId: inactive.user.id,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("warns about a same-name project of the same client (in scope) and allows confirming", async () => {
    const me = await employeeWith(FULL);
    const { clientId } = await makeClient(me.actor);
    await createProject(me.actor, { clientId, name: "Portal" });
    try {
      await createProject(me.actor, { clientId, name: "portal" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect((e as AppError).details?.reason).toBe("possible_duplicate");
    }
    await createProject(me.actor, {
      clientId,
      name: "portal",
      confirmDuplicate: true,
    });

    // Projects outside the actor's scope are never revealed by the warning.
    const own = await employeeWith(withProjectScope(FULL, "own"));
    await createProject(own.actor, { clientId, name: "Portal" });
  });

  it("validates dates, names and Markdown text", async () => {
    const me = await employeeWith(FULL);
    const { clientId } = await makeClient(me.actor);
    expect(
      await errorCode(
        createProject(me.actor, {
          clientId,
          name: "Dates",
          plannedStartDate: "2026-05-02",
          deadline: "2026-05-01",
        }),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(createProject(me.actor, { clientId, name: "<b>" })),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        createProject(me.actor, {
          clientId,
          name: "Long",
          description: "x".repeat(20_001),
        }),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        createProject(me.actor, {
          clientId,
          name: "Bad",
          priority: "critical",
        }),
      ),
    ).toBe("VALIDATION");
  });

  it("inactive marketplaces and Zoho applications cannot be newly chosen but stay on projects", async () => {
    const me = await employeeWith(FULL);
    const market = await makeMarketplace(ctx.superAdmin, "Market A");
    const app = await makeZohoApp(ctx.superAdmin, "Zoho CRM");
    const { projectId, clientId } = await makeProject(me.actor, {
      marketplaceId: market,
      zohoApplicationIds: [app],
    });

    await setItemActive(market, false);
    await setItemActive(app, false);

    const p = await getProject(me.actor, projectId);
    expect(p.marketplace).toMatchObject({ id: market, active: false });
    expect(p.zohoApplications).toEqual([
      expect.objectContaining({ id: app, active: false }),
    ]);

    // Unrelated edits keep them.
    await updateProject(me.actor, {
      projectId,
      expectedVersion: 1,
      name: "Renamed",
    });
    expect((await projectRow(projectId)).marketplaceId).toBe(market);

    expect(
      await errorCode(
        createProject(me.actor, {
          clientId,
          name: "New",
          marketplaceId: market,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        createProject(me.actor, {
          clientId,
          name: "New 2",
          zohoApplicationIds: [app],
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("form options pre-fill only an active client marketplace and never sync later", async () => {
    const me = await employeeWith(FULL);
    const market = await makeMarketplace(ctx.superAdmin, "Market B");
    const { clientId } = await makeClient(me.actor, { marketplaceId: market });
    let opts = await projectFormOptions(me.actor);
    expect(opts.clients.find((c) => c.id === clientId)?.marketplaceId).toBe(
      market,
    );

    const { projectId } = await createProject(me.actor, {
      clientId,
      name: "Prefilled",
      marketplaceId: market,
    });
    // Changing the client's marketplace does not change the project.
    const other = await makeMarketplace(ctx.superAdmin, "Market C");
    await updateClient(me.actor, {
      clientId,
      expectedVersion: 1,
      marketplaceId: other,
    });
    expect((await projectRow(projectId)).marketplaceId).toBe(market);

    await setItemActive(other, false);
    opts = await projectFormOptions(me.actor);
    expect(
      opts.clients.find((c) => c.id === clientId)?.marketplaceId,
    ).toBeNull();
    // Owners are offered only with projects.view at All, as id and name only.
    expect(
      opts.owners?.every(
        (o) => Object.keys(o).sort().join() === "active,label,value",
      ),
    ).toBe(true);
    const assigned = await employeeWith(withProjectScope(FULL, "assigned"));
    expect((await projectFormOptions(assigned.actor)).owners).toBeNull();
  });
});

describe("update", () => {
  it("changes only sent fields, bumps the version and refuses stale versions", async () => {
    const me = await employeeWith(FULL);
    const { projectId } = await makeProject(me.actor, {
      priority: "low",
      description: "Keep me",
    });
    const r = await updateProject(me.actor, {
      projectId,
      expectedVersion: 1,
      priority: "urgent",
    });
    expect(r).toEqual({ changed: true, version: 2 });
    const row = await projectRow(projectId);
    expect(row.priority).toBe("urgent");
    expect(row.description).toBe("Keep me");
    expect(
      await errorCode(
        updateProject(me.actor, {
          projectId,
          expectedVersion: 1,
          name: "Stale",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await updateProject(me.actor, {
        projectId,
        expectedVersion: 2,
        priority: "urgent",
      }),
    ).toEqual({
      changed: false,
      version: 2,
    });
    const actions = (await projectAudit(projectId)).map((a) => a.action);
    expect(actions).toEqual(["project.created", "project.priority_changed"]);
  });

  it("the client cannot be changed (not an input; immutable in the database)", async () => {
    const me = await employeeWith(FULL);
    const { projectId, clientId } = await makeProject(me.actor);
    const other = await makeClient(me.actor);
    await updateProject(me.actor, {
      projectId,
      expectedVersion: 1,
      clientId: other.clientId,
      name: "Same client",
    });
    expect((await projectRow(projectId)).clientId).toBe(clientId);
  });

  it("owner changes need All and are audited with names", async () => {
    const all = await employeeWith(FULL, "All Owner");
    const own = await employeeWith(withProjectScope(FULL, "own"), "Own Owner");
    const target = await employeeWith([["projects.view", "own"]], "New Owner");
    const mine = await makeProject(own.actor);
    expect(
      await errorCode(
        updateProject(own.actor, {
          projectId: mine.projectId,
          expectedVersion: 1,
          ownerUserId: target.user.id,
        }),
      ),
    ).toBe("FORBIDDEN");
    await updateProject(all.actor, {
      projectId: mine.projectId,
      expectedVersion: 1,
      ownerUserId: target.user.id,
    });
    const last = (await projectAudit(mine.projectId)).at(-1);
    expect(last?.action).toBe("project.owner_changed");
    expect(last?.after).toMatchObject({
      ownerName: expect.stringContaining("New Owner"),
    });
    // The previous owner (own scope) no longer sees it.
    expect(await errorCode(getProject(own.actor, mine.projectId))).toBe(
      "NOT_FOUND",
    );
  });

  it("replaces Zoho applications (association rows are deleted, audited)", async () => {
    const me = await employeeWith(FULL);
    const a = await makeZohoApp(ctx.superAdmin, "Zoho Books");
    const b = await makeZohoApp(ctx.superAdmin, "Zoho Desk");
    const { projectId } = await makeProject(me.actor, {
      zohoApplicationIds: [a],
    });
    await updateProject(me.actor, {
      projectId,
      expectedVersion: 1,
      zohoApplicationIds: [b],
    });
    const rows = await db
      .select()
      .from(projectZohoApplication)
      .where(eq(projectZohoApplication.projectId, projectId));
    expect(rows.map((r) => r.referenceItemId)).toEqual([b]);
    const last = (await projectAudit(projectId)).at(-1);
    expect(last?.before).toMatchObject({ zohoApplicationIds: [a] });
    expect(last?.after).toMatchObject({ zohoApplicationIds: [b] });
  });
});

describe("list and board", () => {
  it("filters, searches and sorts without protected fields", async () => {
    const me = await employeeWith(FULL);
    const { clientId } = await makeClient(me.actor, {
      name: "Acme Searchable",
    });
    const p1 = await createProject(me.actor, {
      clientId,
      name: "Alpha",
      priority: "urgent",
      deadline: "2000-01-01",
    });
    const p2 = await createProject(me.actor, {
      clientId,
      name: "Beta",
      priority: "low",
      internalNotes: "needle-in-notes",
    });

    expect(
      (await listProjects(me.actor, { search: "alp" })).rows.map((r) => r.id),
    ).toEqual([p1.projectId]);
    expect(
      (await listProjects(me.actor, { search: "Acme Search" })).total,
    ).toBe(2);
    // Notes are never searched.
    expect((await listProjects(me.actor, { search: "needle" })).total).toBe(0);
    expect(
      (await listProjects(me.actor, { priority: "low" })).rows.map((r) => r.id),
    ).toEqual([p2.projectId]);
    expect(
      (await listProjects(me.actor, { deadline: "overdue" })).rows.map(
        (r) => r.id,
      ),
    ).toEqual([p1.projectId]);
    const byPriority = await listProjects(me.actor, {
      sort: "priority",
      dir: "desc",
    });
    expect(byPriority.rows[0].id).toBe(p1.projectId);
    // Rows carry no notes, descriptions or pricing.
    expect(Object.keys(byPriority.rows[0])).not.toEqual(
      expect.arrayContaining(["internalNotes"]),
    );
  });

  it("archived projects are hidden by default and from the board", async () => {
    const me = await employeeWith(FULL);
    const { projectId } = await makeProject(me.actor);
    const v = await moveTo(me.actor, projectId, "Completed");
    await archiveProject(me.actor, { projectId, expectedVersion: v });
    expect((await listProjects(me.actor)).total).toBe(0);
    expect((await listProjects(me.actor, { archive: "archived" })).total).toBe(
      1,
    );
    const board = await getKanban(me.actor);
    expect(board.columns.flatMap((c) => c.cards)).toHaveLength(0);
  });

  it("board columns follow active statuses; inactive ones appear only while used", async () => {
    const me = await employeeWith(FULL);
    await makeProject(me.actor);
    const board = await getKanban(me.actor);
    expect(board.columns.map((c) => c.status.label)).toEqual([
      "Not Started",
      "In Progress",
      "Under Review",
      "On Hold",
      "Completed",
      "Cancelled",
    ]);
    expect(board.columns[0].total).toBe(1);
    expect(board.allowed).toEqual({
      changeStatus: true,
      cancel: true,
      reopen: true,
    });
  });
});
