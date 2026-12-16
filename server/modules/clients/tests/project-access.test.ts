// Clients reached through projects (clients.view at Assigned): owners and
// current assignees of non-archived projects can see the project's client
// everywhere clients are shown (list, detail, contacts, counts, search,
// activity, global audit, CSV) as long as they also hold projects.view with
// a scope that includes the project. The access is read-only and ends on
// the next request when any condition stops holding.
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { rolePermission } from "@/server/modules/access/schema";
import { client, clientContact } from "@/server/modules/clients/schema";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import {
  exportAuditCsv,
  listAuditEntries,
} from "@/server/modules/audit/service";
import { listClientActivity } from "@/server/modules/clients/activity-service";
import {
  activateClient,
  archiveClient,
  deactivateClient,
  getClient,
  listClients,
  updateClient,
} from "@/server/modules/clients/client-service";
import {
  addContact,
  deactivateContact,
  setPrimaryContact,
  updateContact,
} from "@/server/modules/clients/contact-service";
import {
  addAssignment,
  removeAssignment,
} from "@/server/modules/projects/assignment-service";
import { archiveProject } from "@/server/modules/projects/lifecycle-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { FULL, makeProject, moveTo } from "../../projects/tests/helpers";
import { deactivateEmployeeRow, employeeWith, makeClient } from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let boss: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  boss = await employeeWith(FULL, "Project Boss");
});

// Every client action and field permission, so that each mutation gets past
// the action and field checks and is refused only by the read-only rule for
// clients reached through projects (clients.view stays at Assigned; Carol
// owns no client).
const CAROL_GRANTS = [
  ["clients.view", "assigned"],
  ["clients.view_activity", "assigned"],
  ["clients.update", null],
  ["clients.manage_contacts", null],
  ["clients.activate", null],
  ["clients.archive", null],
  ["clients.deactivate", null],
  ["clients.restore", null],
  ["clients.fields.contact_details.read", null],
  ["clients.fields.contact_details.edit", null],
  ["clients.fields.internal_notes.read", null],
  ["clients.fields.internal_notes.edit", null],
  ["projects.view", "assigned"],
  ["audit.view", "all"],
  ["audit.export", "all"],
] as const;

async function scenario(projectsScope: "assigned" | "own" | null = "assigned") {
  const grants = CAROL_GRANTS.filter(
    ([k]) => projectsScope !== null || k !== "projects.view",
  ).map(([k, s]) =>
    k === "projects.view" ? ([k, projectsScope] as const) : ([k, s] as const),
  );
  const carol = await employeeWith(grants, "Carol Assigned");
  const { clientId } = await makeClient(ctx.superAdmin, {
    name: "Orchid Reached Client",
  });
  const contact = await addContact(ctx.superAdmin, {
    clientId,
    name: "Reached Contact",
    email: "reached@example.test",
  });
  const p = await makeProject(boss.actor, { clientId });
  const hidden = await makeClient(ctx.superAdmin, {
    name: "Orchid Unrelated Client",
  });
  return {
    carol,
    clientId,
    contactId: contact.contactId,
    projectId: p.projectId,
    hiddenId: hidden.clientId,
  };
}

async function sees(
  actor: Parameters<typeof listClients>[0],
  clientId: string,
) {
  const list = await listClients(actor, { status: "all" });
  const inList = list.rows.some((r) => r.id === clientId);
  const detail = (await errorCode(getClient(actor, clientId))) === "OK";
  return inList && detail;
}

describe("clients reached through projects", () => {
  it("nothing without a project relation", async () => {
    const s = await scenario();
    expect(await sees(s.carol.actor, s.clientId)).toBe(false);
    expect((await listClients(s.carol.actor, { status: "all" })).total).toBe(0);
  });

  it("an assignee sees the client in list, detail, contacts, counts, search, activity, audit and CSV", async () => {
    const s = await scenario();
    await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    const carol = await actorOf(s.carol.user.id);

    const list = await listClients(carol, { status: "all" });
    expect(list.rows.map((r) => r.id)).toEqual([s.clientId]);
    expect(list.total).toBe(1);
    expect(
      (await listClients(carol, { status: "all", search: "Orchid" })).total,
    ).toBe(1);

    const detail = await getClient(carol, s.clientId);
    expect(detail.contacts.map((c) => c.email)).toContain(
      "reached@example.test",
    );

    expect(
      (await listClientActivity(carol, { clientId: s.clientId })).total,
    ).toBeGreaterThan(0);
    const audit = await listAuditEntries(carol, { entityType: "client" });
    expect(audit.rows.every((r) => r.entityId === s.clientId)).toBe(true);
    expect(audit.total).toBeGreaterThan(0);
    const csv = await exportAuditCsv(carol, { entityType: "client" });
    expect(csv.rowCount).toBe(audit.total);
    expect(csv.csv).not.toContain(s.hiddenId);

    expect(await errorCode(getClient(carol, s.hiddenId))).toBe("NOT_FOUND");
  });

  it("the project owner qualifies too, and so does a completed (not archived) project", async () => {
    const s = await scenario();
    const owned = await makeProject(boss.actor, {
      clientId: s.clientId,
      ownerUserId: s.carol.user.id,
      name: "Carol's",
    });
    expect(await sees(s.carol.actor, s.clientId)).toBe(true);
    await moveTo(boss.actor, owned.projectId, "Completed");
    expect(await sees(s.carol.actor, s.clientId)).toBe(true);
  });

  it("the access is read-only: no client or contact changes, no lifecycle actions", async () => {
    const s = await scenario();
    await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    const carol = s.carol.actor;
    const snapshot = async () => ({
      client: await db.select().from(client).where(eq(client.id, s.clientId)),
      contacts: await db
        .select()
        .from(clientContact)
        .where(eq(clientContact.clientId, s.clientId))
        .orderBy(asc(clientContact.id)),
    });
    const before = await snapshot();
    expect(before.client[0].version).toBe(1);

    expect(
      await errorCode(
        updateClient(carol, {
          clientId: s.clientId,
          expectedVersion: 1,
          name: "Changed",
          internalNotes: "Changed",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        addContact(carol, {
          clientId: s.clientId,
          name: "New Person",
          email: "new@example.test",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        updateContact(carol, {
          contactId: s.contactId,
          expectedVersion: 1,
          name: "Renamed",
          email: "renamed@example.test",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        setPrimaryContact(carol, {
          contactId: s.contactId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        deactivateContact(carol, {
          contactId: s.contactId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        deactivateClient(carol, { clientId: s.clientId, expectedVersion: 1 }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        activateClient(carol, { clientId: s.clientId, expectedVersion: 1 }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        archiveClient(carol, { clientId: s.clientId, expectedVersion: 1 }),
      ),
    ).toBe("FORBIDDEN");
    // Nothing was written by any refused call.
    expect(await snapshot()).toEqual(before);
    const d = await getClient(carol, s.clientId);
    expect(d.allowed).toMatchObject({
      update: false,
      manageContacts: false,
      deactivate: false,
      archive: false,
      restore: false,
    });
  });
});

describe("access ends on the next request", () => {
  it("when the assignment is removed", async () => {
    const s = await scenario();
    const { assignmentId } = await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    expect(await sees(s.carol.actor, s.clientId)).toBe(true);
    await removeAssignment(boss.actor, {
      projectId: s.projectId,
      assignmentId,
    });
    expect(await sees(s.carol.actor, s.clientId)).toBe(false);
    expect(
      await errorCode(
        listClientActivity(s.carol.actor, { clientId: s.clientId }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      (await listAuditEntries(s.carol.actor, { entityType: "client" })).total,
    ).toBe(0);
  });

  it("when projects.view is revoked", async () => {
    const s = await scenario();
    await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    await db
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, s.carol.roleId),
          eq(rolePermission.permissionKey, "projects.view"),
        ),
      );
    expect(await sees(await actorOf(s.carol.user.id), s.clientId)).toBe(false);
  });

  it("when projects.view is held only at Own (assignments no longer count)", async () => {
    const s = await scenario("own");
    await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    expect(await sees(s.carol.actor, s.clientId)).toBe(false);
    // Owned projects still count at Own.
    await makeProject(boss.actor, {
      clientId: s.clientId,
      ownerUserId: s.carol.user.id,
      name: "Owned",
    });
    expect(await sees(s.carol.actor, s.clientId)).toBe(true);
  });

  it("without projects.view at all (fails closed)", async () => {
    const s = await scenario(null);
    await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    expect(await sees(s.carol.actor, s.clientId)).toBe(false);
  });

  it("when the project is archived", async () => {
    const s = await scenario();
    await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    const v = await moveTo(boss.actor, s.projectId, "Completed");
    expect(await sees(s.carol.actor, s.clientId)).toBe(true);
    await archiveProject(boss.actor, {
      projectId: s.projectId,
      expectedVersion: v,
    });
    expect(await sees(s.carol.actor, s.clientId)).toBe(false);
  });

  it("when the Projects module is disabled", async () => {
    const s = await scenario();
    await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    await setModuleEnabled(ctx.admin, {
      moduleKey: "projects",
      enabled: false,
    });
    expect(await sees(await actorOf(s.carol.user.id), s.clientId)).toBe(false);
    await setModuleEnabled(ctx.admin, { moduleKey: "projects", enabled: true });
    expect(await sees(await actorOf(s.carol.user.id), s.clientId)).toBe(true);
  });

  it("when the employee is deactivated", async () => {
    const s = await scenario();
    await addAssignment(boss.actor, {
      projectId: s.projectId,
      userId: s.carol.user.id,
    });
    await deactivateEmployeeRow(s.carol.user.id);
    expect(
      await errorCode(listClients(await actorOf(s.carol.user.id))),
    ).not.toBe("OK");
  });
});
