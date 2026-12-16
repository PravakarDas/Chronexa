// Review finding M1 (approved fix, 2026-12-16): creating or duplicating a
// project for a client needs ownership of the client or clients.view at
// All. Seeing the client only through a project assignment (clients.view at
// Assigned) is read-only and never allows new projects, so an assignment
// cannot be turned into lasting client access by creating an owned project.
// Service-level calls with forged ids are the same path as direct Server
// Action requests (thin adapters over these services). Concurrency tests are
// deterministic (backendBlockedBy), never timing-based. Synthetic data.
import { count } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import {
  getClient,
  updateClient,
} from "@/server/modules/clients/client-service";
import {
  addAssignment,
  removeAssignment,
} from "@/server/modules/projects/assignment-service";
import { duplicateProject } from "@/server/modules/projects/duplicate-service";
import {
  createProject,
  projectFormOptions,
} from "@/server/modules/projects/project-service";
import {
  project,
  projectAssignment,
  projectLink,
  projectPricing,
  projectStatusChange,
  projectZohoApplication,
} from "@/server/modules/projects/schema";
import type { Scope } from "@/server/core/registry/types";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  backendBlockedBy,
  openConnection,
  releaseConnections,
} from "@/test/locks";
import {
  FULL,
  PROJECT_ACTIONS,
  PROJECT_FIELDS_EDIT,
  employeeWith,
  makeClient,
  makeProject,
} from "./helpers";

let boss: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  boss = await employeeWith(FULL, "Ownership Boss");
});

afterEach(async () => {
  await releaseConnections();
});

/** Every project action and field at the given scope, plus clients.view. */
function creator(clientsScope: Scope, name: string) {
  return employeeWith(
    [
      ...PROJECT_ACTIONS.map(
        ([k, s]) => [k, s === null ? null : "assigned"] as const,
      ),
      ...PROJECT_FIELDS_EDIT,
      ["clients.view", clientsScope],
    ],
    name,
  );
}

async function rowCounts() {
  const n = async (t: PgTable) =>
    (await db.select({ n: count() }).from(t))[0].n;
  return {
    projects: await n(project),
    assignments: await n(projectAssignment),
    links: await n(projectLink),
    pricing: await n(projectPricing),
    zoho: await n(projectZohoApplication),
    history: await n(projectStatusChange),
  };
}

/**
 * Runs `op` only after counting rows, so its rejection is awaited (and
 * asserted) at once and "before" really precedes the attempt.
 */
async function refused(op: () => Promise<unknown>) {
  const before = await rowCounts();
  const code = await errorCode(op());
  expect(await rowCounts()).toEqual(before);
  return code;
}

/** Carol sees `clientId` only because she is assigned to one of its projects. */
async function assignedOnly() {
  const carol = await creator("assigned", "Carol Assigned");
  const { clientId } = await makeClient(boss.actor, { name: "Reached Client" });
  const src = await makeProject(boss.actor, {
    clientId,
    name: "Reached Project",
    description: "Source description",
  });
  const { assignmentId } = await addAssignment(boss.actor, {
    projectId: src.projectId,
    userId: carol.user.id,
  });
  return { carol, clientId, sourceProjectId: src.projectId, assignmentId };
}

describe("assignment-derived client access cannot create projects", () => {
  it("create is refused (FORBIDDEN), nothing is written, the client is not offered", async () => {
    const s = await assignedOnly();
    // Carol does see the client (read-only).
    expect((await getClient(s.carol.actor, s.clientId)).id).toBe(s.clientId);
    expect(
      await refused(() =>
        createProject(s.carol.actor, { clientId: s.clientId, name: "Sneaky" }),
      ),
    ).toBe("FORBIDDEN");
    // Forged extras change nothing (direct requests take the same path).
    expect(
      await refused(() =>
        createProject(s.carol.actor, {
          clientId: s.clientId,
          name: "Sneaky 2",
          confirmDuplicate: true,
          ownerUserId: s.carol.user.id,
        }),
      ),
    ).toBe("FORBIDDEN");
    const options = await projectFormOptions(s.carol.actor);
    expect(options.clients.map((c) => c.id)).not.toContain(s.clientId);
    expect(
      (await getClient(s.carol.actor, s.clientId)).allowed.createProject,
    ).toBe(false);
  });

  it("duplicating into that client is refused, with or without copy options", async () => {
    const s = await assignedOnly();
    for (const copy of [
      [],
      ["description", "links", "assignments", "pricing"],
    ]) {
      expect(
        await refused(() =>
          duplicateProject(s.carol.actor, {
            sourceProjectId: s.sourceProjectId,
            clientId: s.clientId,
            name: "Copy",
            copy,
            confirmDuplicate: true,
            confirmCrossClientCopy: true,
          }),
        ),
        copy.join(","),
      ).toBe("FORBIDDEN");
    }
  });

  it("removing the assignment removes the client access entirely", async () => {
    const s = await assignedOnly();
    await removeAssignment(boss.actor, {
      projectId: s.sourceProjectId,
      assignmentId: s.assignmentId,
    });
    expect(await errorCode(getClient(s.carol.actor, s.clientId))).toBe(
      "NOT_FOUND",
    );
    expect(
      await refused(() =>
        createProject(s.carol.actor, { clientId: s.clientId, name: "Later" }),
      ),
    ).toBe("NOT_FOUND");
    expect((await projectFormOptions(s.carol.actor)).clients).toEqual([]);
  });
});

describe("ownership or All client scope allows new projects", () => {
  it("the client's owner can create and duplicate with the project permissions only (no clients.update)", async () => {
    const owner = await creator("own", "Olive Owner");
    const { clientId } = await makeClient(boss.actor, {
      name: "Olive's Client",
      ownerUserId: owner.user.id,
    });
    expect((await getClient(owner.actor, clientId)).allowed).toMatchObject({
      update: false,
      createProject: true,
    });
    expect(
      (await projectFormOptions(owner.actor)).clients.map((c) => c.id),
    ).toEqual([clientId]);

    const r = await createProject(owner.actor, {
      clientId,
      name: "Owned work",
    });
    const copy = await duplicateProject(owner.actor, {
      sourceProjectId: r.projectId,
      clientId,
      name: "Owned copy",
    });
    expect(copy.projectId).toBeTruthy();
  });

  it("clients.view at All allows creating for a client owned by someone else", async () => {
    const all = await creator("all", "Alma All");
    const { clientId } = await makeClient(boss.actor, {
      name: "Boss's Client",
    });
    expect(
      (await projectFormOptions(all.actor)).clients.map((c) => c.id),
    ).toContain(clientId);
    expect((await getClient(all.actor, clientId)).allowed.createProject).toBe(
      true,
    );
    const r = await createProject(all.actor, {
      clientId,
      name: "All-scope work",
    });
    expect(r.projectId).toBeTruthy();
  });

  it("an owner who is also assigned keeps the right through ownership, not the assignment", async () => {
    const s = await assignedOnly();
    await updateClient(boss.actor, {
      clientId: s.clientId,
      expectedVersion: 1,
      ownerUserId: s.carol.user.id,
    });
    const r = await createProject(s.carol.actor, {
      clientId: s.clientId,
      name: "Now owned",
    });
    expect(r.projectId).toBeTruthy();
  });
});

describe("concurrency cannot bypass the rule", () => {
  it("an owner change committed while a create waits is seen: the create is refused", async () => {
    const s = await assignedOnly();
    await updateClient(boss.actor, {
      clientId: s.clientId,
      expectedVersion: 1,
      ownerUserId: s.carol.user.id,
    });
    const before = await rowCounts();

    const a = await openConnection();
    await a.client.query("begin");
    await a.client.query(
      "update client set owner_user_id = $2, version = version + 1, updated_at = now() where id = $1",
      [s.clientId, boss.user.id],
    );
    // Carol's create locks the client FOR SHARE and must wait for A.
    const create = errorCode(
      createProject(s.carol.actor, { clientId: s.clientId, name: "Racing" }),
    );
    await backendBlockedBy(a.pid);
    await a.client.query("commit");
    // She still sees the client through her assignment, but no longer owns it.
    expect(await create).toBe("FORBIDDEN");
    expect(await rowCounts()).toEqual(before);
  });

  it("narrowing clients.view from All while a create waits is seen: the create is refused", async () => {
    const s = await assignedOnly();
    const all = await creator("all", "Narrowed");
    await addAssignment(boss.actor, {
      projectId: s.sourceProjectId,
      userId: all.user.id,
    });
    const before = await rowCounts();

    const a = await openConnection();
    await a.client.query("begin");
    // Same row lock a role change takes; lockActor's FOR SHARE waits for it.
    await a.client.query(
      "update role set description = 'narrowing' where id = $1",
      [all.roleId],
    );
    await a.client.query(
      "update role_permission set scope = 'assigned' where role_id = $1 and permission_key = 'clients.view'",
      [all.roleId],
    );
    const create = errorCode(
      createProject(all.actor, { clientId: s.clientId, name: "Racing" }),
    );
    await backendBlockedBy(a.pid);
    await a.client.query("commit");
    // Re-loaded under lock: Assigned scope, client reached only through the
    // assignment, so read-only.
    expect(await create).toBe("FORBIDDEN");
    expect(await rowCounts()).toEqual(before);
  });
});
