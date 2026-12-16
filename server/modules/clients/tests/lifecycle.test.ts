// Client lifecycle: active / inactive / archived, restore, read-only archived
// clients, list filters, database guards and the public API for new work.
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import {
  activateClient,
  archiveClient,
  deactivateClient,
  getClient,
  listClients,
  restoreClient,
  updateClient,
} from "@/server/modules/clients/client-service";
import { assertClientOpenForNewWork } from "@/server/modules/clients/public-api";
import { client } from "@/server/modules/clients/schema";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { FULL_CLIENT_GRANTS, employeeWith, makeClient } from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

async function row(id: string) {
  const [r] = await db.select().from(client).where(eq(client.id, id));
  return r;
}

async function actionsFor(id: string) {
  const rows = await db
    .select({
      action: auditLog.action,
      before: auditLog.before,
      after: auditLog.after,
    })
    .from(auditLog)
    .where(and(eq(auditLog.entityType, "client"), eq(auditLog.entityId, id)))
    // occurred_at is now() of the writing transaction (microseconds); each
    // step below is a separate, awaited transaction, so the order is strict.
    .orderBy(asc(auditLog.occurredAt));
  return rows;
}

describe("transitions", () => {
  it("active → inactive → active, each audited and versioned", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    expect((await row(clientId)).status).toBe("active");

    const d = await deactivateClient(ctx.superAdmin, {
      clientId,
      expectedVersion: 1,
    });
    expect(d.version).toBe(2);
    let r = await row(clientId);
    expect(r.status).toBe("inactive");
    expect(r.deactivatedAt).not.toBeNull();
    expect(r.deactivatedBy).toBe(ctx.superAdmin.userId);

    expect(
      await errorCode(
        deactivateClient(ctx.superAdmin, { clientId, expectedVersion: 2 }),
      ),
    ).toBe("CONFLICT");

    await activateClient(ctx.superAdmin, { clientId, expectedVersion: 2 });
    r = await row(clientId);
    expect(r.status).toBe("active");
    expect(r.deactivatedAt).toBeNull();
    expect(
      await errorCode(
        activateClient(ctx.superAdmin, { clientId, expectedVersion: 3 }),
      ),
    ).toBe("CONFLICT");

    const acts = (await actionsFor(clientId)).map((a) => a.action);
    expect(acts).toEqual([
      "client.created",
      "client.deactivated",
      "client.activated",
    ]);
  });

  it("stale versions are rejected", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    await deactivateClient(ctx.superAdmin, { clientId, expectedVersion: 1 });
    expect(
      await errorCode(
        activateClient(ctx.superAdmin, { clientId, expectedVersion: 1 }),
      ),
    ).toBe("CONFLICT");
  });

  it("archive makes a client inactive and read-only; restore returns it as inactive", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    await archiveClient(ctx.superAdmin, { clientId, expectedVersion: 1 });
    let r = await row(clientId);
    expect(r.status).toBe("inactive");
    expect(r.archivedAt).not.toBeNull();
    expect(r.archivedBy).toBe(ctx.superAdmin.userId);

    expect(
      await errorCode(
        archiveClient(ctx.superAdmin, { clientId, expectedVersion: 2 }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        updateClient(ctx.superAdmin, {
          clientId,
          expectedVersion: 2,
          name: "Renamed",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        activateClient(ctx.superAdmin, { clientId, expectedVersion: 2 }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        deactivateClient(ctx.superAdmin, { clientId, expectedVersion: 2 }),
      ),
    ).toBe("CONFLICT");

    // Still readable.
    const detail = await getClient(ctx.superAdmin, clientId);
    expect(detail.archived).toBe(true);

    await restoreClient(ctx.superAdmin, { clientId, expectedVersion: 2 });
    r = await row(clientId);
    expect(r.archivedAt).toBeNull();
    expect(r.status).toBe("inactive");
    expect(
      await errorCode(
        restoreClient(ctx.superAdmin, { clientId, expectedVersion: 3 }),
      ),
    ).toBe("CONFLICT");

    // Activation is a separate step.
    await activateClient(ctx.superAdmin, { clientId, expectedVersion: 3 });
    expect((await row(clientId)).status).toBe("active");
    expect((await actionsFor(clientId)).map((a) => a.action)).toEqual([
      "client.created",
      "client.archived",
      "client.restored",
      "client.activated",
    ]);
  });

  it("archiving an inactive client keeps its original deactivation time", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    await deactivateClient(ctx.superAdmin, { clientId, expectedVersion: 1 });
    const before = (await row(clientId)).deactivatedAt;
    await archiveClient(ctx.superAdmin, { clientId, expectedVersion: 2 });
    expect((await row(clientId)).deactivatedAt).toEqual(before);
  });
});

describe("permissions", () => {
  it("each transition needs its own action", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const viewer = await employeeWith([["clients.view", "all"]]);
    for (const fn of [
      activateClient,
      deactivateClient,
      archiveClient,
      restoreClient,
    ]) {
      expect(
        await errorCode(fn(viewer.actor, { clientId, expectedVersion: 1 })),
      ).toBe("FORBIDDEN");
    }
    const noArchive = await employeeWith(
      FULL_CLIENT_GRANTS.filter(([k]) => k !== "clients.archive"),
    );
    expect(
      await errorCode(
        archiveClient(noArchive.actor, { clientId, expectedVersion: 1 }),
      ),
    ).toBe("FORBIDDEN");
    await deactivateClient(noArchive.actor, { clientId, expectedVersion: 1 });
  });

  it("preset roles have no client access by default", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    for (const a of [ctx.admin, ctx.manager, ctx.developer]) {
      expect(await errorCode(listClients(a))).toBe("FORBIDDEN");
      expect(await errorCode(getClient(a, clientId))).toBe("FORBIDDEN");
      expect(
        await errorCode(archiveClient(a, { clientId, expectedVersion: 1 })),
      ).toBe("FORBIDDEN");
    }
  });
});

describe("list filters", () => {
  it("current hides archived; each status filter is exact", async () => {
    const a = await makeClient(ctx.superAdmin, { name: "Filter Active" });
    const i = await makeClient(ctx.superAdmin, { name: "Filter Inactive" });
    const x = await makeClient(ctx.superAdmin, { name: "Filter Archived" });
    await deactivateClient(ctx.superAdmin, {
      clientId: i.clientId,
      expectedVersion: 1,
    });
    await archiveClient(ctx.superAdmin, {
      clientId: x.clientId,
      expectedVersion: 1,
    });

    const ids = async (status?: string) =>
      (await listClients(ctx.superAdmin, status ? { status } : {})).rows
        .map((r) => r.id)
        .sort();
    expect(await ids()).toEqual([a.clientId, i.clientId].sort());
    expect(await ids("active")).toEqual([a.clientId]);
    expect(await ids("inactive")).toEqual([i.clientId]);
    expect(await ids("archived")).toEqual([x.clientId]);
    expect(await ids("all")).toEqual(
      [a.clientId, i.clientId, x.clientId].sort(),
    );
    const archivedRow = (
      await listClients(ctx.superAdmin, { status: "archived" })
    ).rows[0];
    expect(archivedRow.archived).toBe(true);
  });
});

describe("database guards", () => {
  it("clients cannot be deleted or truncated, and code / created_at are immutable", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    expect(
      (
        await pool
          .query("delete from client where id = $1", [clientId])
          .catch((e) => e)
      ).code,
    ).toBe("42501");
    expect(
      (await pool.query("truncate client cascade").catch((e) => e)).code,
    ).toBe("42501");
    expect(
      (
        await pool
          .query(
            "update client set created_at = now() - interval '1 day' where id = $1",
            [clientId],
          )
          .catch((e) => e)
      ).code,
    ).toBe("42501");
  });

  it("an archived row only accepts the update that restores it", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    await archiveClient(ctx.superAdmin, { clientId, expectedVersion: 1 });
    expect(
      (
        await pool
          .query("update client set name = 'Changed' where id = $1", [clientId])
          .catch((e) => e)
      ).code,
    ).toBe("42501");
    await pool.query(
      "update client set archived_at = null, archived_by = null, version = version + 1 where id = $1",
      [clientId],
    );
    expect((await row(clientId)).archivedAt).toBeNull();
  });

  it("status and timestamps must agree", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    expect(
      (
        await pool
          .query("update client set status = 'inactive' where id = $1", [
            clientId,
          ])
          .catch((e) => e)
      ).code,
    ).toBe("23514");
    expect(
      (
        await pool
          .query("update client set archived_at = now() where id = $1", [
            clientId,
          ])
          .catch((e) => e)
      ).code,
    ).toBe("23514");
  });
});

describe("assertClientOpenForNewWork", () => {
  it("allows active clients only", async () => {
    const a = await makeClient(ctx.superAdmin, { name: "Open One" });
    const i = await makeClient(ctx.superAdmin, { name: "Paused One" });
    const x = await makeClient(ctx.superAdmin, { name: "Closed One" });
    await deactivateClient(ctx.superAdmin, {
      clientId: i.clientId,
      expectedVersion: 1,
    });
    await archiveClient(ctx.superAdmin, {
      clientId: x.clientId,
      expectedVersion: 1,
    });

    await db.transaction((tx) => assertClientOpenForNewWork(tx, a.clientId));
    expect(
      await errorCode(
        db.transaction((tx) => assertClientOpenForNewWork(tx, i.clientId)),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        db.transaction((tx) => assertClientOpenForNewWork(tx, x.clientId)),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        db.transaction((tx) =>
          assertClientOpenForNewWork(
            tx,
            "00000000-0000-4000-8000-000000000000",
          ),
        ),
      ),
    ).toBe("NOT_FOUND");
  });
});
