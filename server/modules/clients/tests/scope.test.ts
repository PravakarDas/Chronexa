// Record scope for clients: Own = owner_user_id is the actor; Assigned adds
// clients of projects the actor owns or is assigned to (covered in
// project-access.test.ts); All sees everything. Out-of-scope clients are
// NOT_FOUND everywhere. Also: module switch, prerequisites, activity scope
// and access revoked between page load and submit.
import { and, eq, isNotNull } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { rolePermission } from "@/server/modules/access/schema";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { listClientActivity } from "@/server/modules/clients/activity-service";
import {
  archiveClient,
  deactivateClient,
  getClient,
  listClients,
  updateClient,
} from "@/server/modules/clients/client-service";
import { addContact } from "@/server/modules/clients/contact-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  FULL_CLIENT_GRANTS,
  employeeWith,
  makeClient,
  withScope,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

const MISSING = "00000000-0000-4000-8000-000000000000";

async function listedIds(actor: Parameters<typeof listClients>[0]) {
  return (await listClients(actor, { status: "all" })).rows
    .map((r) => r.id)
    .sort();
}

describe("own scope", () => {
  it("sees and changes only clients it owns", async () => {
    const alice = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Alice Own",
    );
    const bob = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Bob Own",
    );
    const mine = await makeClient(alice.actor, { name: "Alice Client" });
    const theirs = await makeClient(bob.actor, { name: "Bob Client" });
    const unowned = await makeClient(ctx.superAdmin, { name: "House Client" });

    expect(await listedIds(alice.actor)).toEqual([mine.clientId]);
    const page = await listClients(alice.actor, { status: "all" });
    expect(page.total).toBe(1);
    expect(page.scope).toBe("own");

    await getClient(alice.actor, mine.clientId);
    for (const id of [theirs.clientId, unowned.clientId, MISSING]) {
      expect(await errorCode(getClient(alice.actor, id))).toBe("NOT_FOUND");
      expect(
        await errorCode(
          updateClient(alice.actor, {
            clientId: id,
            expectedVersion: 1,
            name: "Taken",
          }),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(
          deactivateClient(alice.actor, { clientId: id, expectedVersion: 1 }),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(
          archiveClient(alice.actor, { clientId: id, expectedVersion: 1 }),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(
          addContact(alice.actor, {
            clientId: id,
            name: "Extra Contact",
            email: "x@example.test",
          }),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(listClientActivity(alice.actor, { clientId: id })),
      ).toBe("NOT_FOUND");
    }
  });

  it("search counts never include out-of-scope clients", async () => {
    const alice = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Alice Own",
    );
    await makeClient(alice.actor, { name: "Searchable Mine" });
    await makeClient(ctx.superAdmin, { name: "Searchable Hidden" });
    const r = await listClients(alice.actor, {
      search: "Searchable",
      status: "all",
    });
    expect(r.total).toBe(1);
    expect(r.rows.map((x) => x.name)).toEqual(["Searchable Mine"]);
  });

  it("losing ownership removes access", async () => {
    const alice = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Alice Own",
    );
    const bob = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Bob Own",
    );
    const c = await makeClient(alice.actor);
    await updateClient(ctx.superAdmin, {
      clientId: c.clientId,
      expectedVersion: 1,
      ownerUserId: bob.user.id,
    });
    expect(await errorCode(getClient(alice.actor, c.clientId))).toBe(
      "NOT_FOUND",
    );
    await getClient(bob.actor, c.clientId);
  });
});

describe("assigned scope", () => {
  it("adds nothing beyond own without a project relation", async () => {
    const carol = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "assigned"),
      "Carol Assigned",
    );
    const mine = await makeClient(carol.actor, { name: "Carol Client" });
    const other = await makeClient(ctx.superAdmin, { name: "Somebody Else" });
    expect(await listedIds(carol.actor)).toEqual([mine.clientId]);
    expect(await errorCode(getClient(carol.actor, other.clientId))).toBe(
      "NOT_FOUND",
    );
  });
});

describe("all scope", () => {
  it("sees every client", async () => {
    const dana = await employeeWith(FULL_CLIENT_GRANTS, "Dana All");
    const ids = [
      (await makeClient(ctx.superAdmin)).clientId,
      (await makeClient(dana.actor)).clientId,
    ];
    expect(await listedIds(dana.actor)).toEqual(ids.sort());
  });
});

describe("activity scope", () => {
  it("view_activity is checked against the client as well as view", async () => {
    const viewer = await employeeWith(
      [
        ["clients.view", "all"],
        ["clients.view_activity", "own"],
      ],
      "Narrow Activity",
    );
    const own = await makeClient(ctx.superAdmin, { name: "Viewer Owned" });
    await updateClient(ctx.superAdmin, {
      clientId: own.clientId,
      expectedVersion: 1,
      ownerUserId: viewer.user.id,
    });
    const other = await makeClient(ctx.superAdmin, {
      name: "Not Viewer Owned",
    });
    await getClient(viewer.actor, other.clientId);
    expect(
      await errorCode(
        listClientActivity(viewer.actor, { clientId: other.clientId }),
      ),
    ).toBe("NOT_FOUND");
    const r = await listClientActivity(viewer.actor, {
      clientId: own.clientId,
    });
    expect(r.total).toBeGreaterThan(0);
  });

  it("activity needs clients.view_activity", async () => {
    const viewer = await employeeWith([["clients.view", "all"]]);
    const c = await makeClient(ctx.superAdmin);
    expect(
      await errorCode(
        listClientActivity(viewer.actor, { clientId: c.clientId }),
      ),
    ).toBe("FORBIDDEN");
  });
});

describe("grants and switches", () => {
  it("actions without clients.view are refused as missing prerequisites", async () => {
    const odd = await employeeWith([["clients.create", null]]);
    expect(await errorCode(makeClient(odd.actor))).toBe("MISSING_PREREQUISITE");
    const narrow = await employeeWith([
      ["clients.view", "own"],
      ["clients.view_activity", "all"],
    ]);
    const c = await makeClient(ctx.superAdmin);
    expect(
      await errorCode(
        listClientActivity(narrow.actor, { clientId: c.clientId }),
      ),
    ).toBe("MISSING_PREREQUISITE");
  });

  it("disabling the Clients module blocks everyone, Super Admin included", async () => {
    const c = await makeClient(ctx.superAdmin);
    await setModuleEnabled(ctx.admin, { moduleKey: "clients", enabled: false });
    const sa = await actorOf(ctx.users.superAdmin.id);
    expect(await errorCode(listClients(sa))).toBe("MODULE_DISABLED");
    expect(await errorCode(getClient(sa, c.clientId))).toBe("MODULE_DISABLED");
    // A stale actor loaded before the switch is re-checked inside the write.
    expect(
      await errorCode(
        updateClient(ctx.superAdmin, {
          clientId: c.clientId,
          expectedVersion: 1,
          name: "After Off",
        }),
      ),
    ).toBe("MODULE_DISABLED");
    await setModuleEnabled(ctx.admin, { moduleKey: "clients", enabled: true });
    await getClient(await actorOf(ctx.users.superAdmin.id), c.clientId);
  });

  it("access revoked after the actor was loaded is enforced on the next write", async () => {
    const eve = await employeeWith(FULL_CLIENT_GRANTS, "Eve Revoked");
    const c = await makeClient(eve.actor);
    await db
      .delete(rolePermission)
      .where(eq(rolePermission.roleId, eve.roleId));
    expect(
      await errorCode(
        updateClient(eve.actor, {
          clientId: c.clientId,
          expectedVersion: 1,
          name: "Too Late",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        addContact(eve.actor, {
          clientId: c.clientId,
          name: "Late",
          email: "late@example.test",
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("narrowing the scope after load is enforced on the next write", async () => {
    const frank = await employeeWith(FULL_CLIENT_GRANTS, "Frank Narrowed");
    const c = await makeClient(ctx.superAdmin);
    await db
      .update(rolePermission)
      .set({ scope: "own" })
      .where(
        and(
          eq(rolePermission.roleId, frank.roleId),
          isNotNull(rolePermission.scope),
        ),
      );
    expect(
      await errorCode(
        deactivateClient(frank.actor, {
          clientId: c.clientId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("NOT_FOUND");
  });
});
