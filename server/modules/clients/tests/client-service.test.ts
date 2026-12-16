// Client services against chronexa_test: creation, client codes, editing,
// owners, references, duplicate warnings and permissions.
import { and, count, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import { AppError } from "@/server/core/authz/errors";
import { employee } from "@/server/modules/access/schema";
import {
  createClient,
  getClient,
  listClients,
  updateClient,
} from "@/server/modules/clients/client-service";
import { client, clientContact } from "@/server/modules/clients/schema";
import {
  archiveReferenceItem,
  setCountryActive,
  setReferenceItemActive,
} from "@/server/modules/reference-data/service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { createUser } from "@/test/fixtures";
import { installOutbox } from "@/test/mail";
import {
  FULL_CLIENT_GRANTS,
  NO_FIELD_GRANTS,
  deactivateEmployeeRow,
  employeeWith,
  makeChannel,
  makeClient,
  makeMarketplace,
  withScope,
} from "./helpers";

const outbox = installOutbox();
let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

async function errorOf(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error("expected an AppError");
}

describe("create", () => {
  it("needs only type and name, generates a code and makes the creator the owner", async () => {
    const usersBefore = await db.select({ n: count() }).from(user);
    const employeesBefore = await db.select({ n: count() }).from(employee);
    const r = await createClient(ctx.superAdmin, {
      type: "individual",
      name: "Synthetic Person",
    });
    expect(r.code).toBe("CL-00001");
    expect(r.primaryContactId).toBeNull();
    const [row] = await db
      .select()
      .from(client)
      .where(eq(client.id, r.clientId));
    expect(row).toMatchObject({
      type: "individual",
      name: "Synthetic Person",
      status: "active",
      ownerUserId: ctx.superAdmin.userId,
      archivedAt: null,
      version: 1,
    });
    // A client is not an employee or a login account, and no email is sent.
    expect(await db.select({ n: count() }).from(user)).toEqual(usersBefore);
    expect(await db.select({ n: count() }).from(employee)).toEqual(
      employeesBefore,
    );
    expect(outbox.messages).toHaveLength(0);
  });

  it("stores every profile field, normalises values and creates the primary contact", async () => {
    const marketplaceId = await makeMarketplace(ctx.superAdmin);
    const preferredChannelId = await makeChannel(ctx.superAdmin);
    const r = await createClient(ctx.superAdmin, {
      type: "company",
      name: "  Synthetic Holdings  ",
      countryCode: "gb",
      website: "example.test.org",
      industry: "Software",
      address: "1 Example Street\r\nLondon",
      phone: "+44 20 7946 0958",
      preferredChannelId,
      marketplaceId,
      internalNotes: "Synthetic note",
      clientSince: "2024-02-29",
      primaryContact: {
        name: "Synthetic Contact",
        email: "  Contact@Example.TEST ",
        phone: "",
        jobTitle: "Director",
      },
    });
    const c = await getClient(ctx.superAdmin, r.clientId);
    expect(c).toMatchObject({
      name: "Synthetic Holdings",
      countryCode: "GB",
      countryName: "United Kingdom",
      website: "https://example.test.org",
      address: "1 Example Street\nLondon",
      phone: "+44 20 7946 0958",
      internalNotes: "Synthetic note",
      clientSince: "2024-02-29",
      marketplace: { id: marketplaceId, active: true },
      preferredChannel: { id: preferredChannelId, active: true },
    });
    expect(c.contacts).toHaveLength(1);
    expect(c.contacts[0]).toMatchObject({
      id: r.primaryContactId,
      email: "contact@example.test",
      phone: null,
      isPrimary: true,
      status: "active",
    });
    expect(outbox.messages).toHaveLength(0);
  });

  it.each([
    [{ phone: "12" }, "phone"],
    [{ phone: "+1 (555) 01" }, "phone"],
    [{ website: "javascript:alert(1)" }, "website"],
    [{ website: "ftp://example.test" }, "website"],
    [{ countryCode: "GBR" }, "countryCode"],
    [{ clientSince: "2026-02-31" }, "clientSince"],
    [{ name: "" }, "name"],
    [{ name: "<script>" }, "name"],
    [{ type: "partner" }, "type"],
  ])("rejects invalid input %j", async (over, field) => {
    const e = await errorOf(makeClient(ctx.superAdmin, over));
    expect(e.code).toBe("VALIDATION");
    const issues = e.details?.issues as { path: string }[];
    expect(issues.map((i) => i.path)).toContain(field);
  });

  it("accepts international phone numbers", async () => {
    for (const phone of [
      "+880 1712 345678",
      "+1 (555) 010-0199",
      "020 7946 0958",
      "+81-3-1234-5678",
    ]) {
      await makeClient(ctx.superAdmin, { phone });
    }
    expect((await db.select({ n: count() }).from(client))[0].n).toBe(4);
  });

  it("only accepts active countries and active items of the right category", async () => {
    const marketplaceId = await makeMarketplace(ctx.superAdmin);
    const channelId = await makeChannel(ctx.superAdmin);
    expect(
      await errorCode(makeClient(ctx.superAdmin, { countryCode: "ZZ" })),
    ).toBe("CONFLICT");
    // A contact channel is not a marketplace, and the reverse.
    expect(
      await errorCode(makeClient(ctx.superAdmin, { marketplaceId: channelId })),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        makeClient(ctx.superAdmin, { preferredChannelId: marketplaceId }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        makeClient(ctx.superAdmin, {
          marketplaceId: "00000000-0000-4000-8000-000000000000",
        }),
      ),
    ).toBe("CONFLICT");

    await setCountryActive(ctx.superAdmin, {
      code: "FR",
      expectedVersion: 1,
      active: false,
    });
    expect(
      await errorCode(makeClient(ctx.superAdmin, { countryCode: "FR" })),
    ).toBe("CONFLICT");

    await setReferenceItemActive(ctx.superAdmin, {
      id: marketplaceId,
      expectedVersion: 1,
      active: false,
    });
    expect(await errorCode(makeClient(ctx.superAdmin, { marketplaceId }))).toBe(
      "CONFLICT",
    );
    await archiveReferenceItem(ctx.superAdmin, {
      id: channelId,
      expectedVersion: 1,
    });
    expect(
      await errorCode(
        makeClient(ctx.superAdmin, { preferredChannelId: channelId }),
      ),
    ).toBe("CONFLICT");
    expect((await db.select({ n: count() }).from(client))[0].n).toBe(0);
  });

  it("requires clients.create", async () => {
    for (const a of [ctx.admin, ctx.manager, ctx.developer]) {
      expect(await errorCode(makeClient(a))).toBe("FORBIDDEN");
    }
    const viewer = await employeeWith([["clients.view", "all"]]);
    expect(await errorCode(makeClient(viewer.actor))).toBe("FORBIDDEN");
  });

  it("adding a primary contact on the create form needs manage_contacts and contact-detail edit access", async () => {
    const noContacts = await employeeWith(
      FULL_CLIENT_GRANTS.filter(([k]) => k !== "clients.manage_contacts"),
    );
    const contact = { name: "Synthetic Contact", email: "c@example.test" };
    expect(
      await errorCode(
        makeClient(noContacts.actor, { primaryContact: contact }),
      ),
    ).toBe("FORBIDDEN");

    const noDetails = await employeeWith(NO_FIELD_GRANTS);
    expect(
      await errorCode(makeClient(noDetails.actor, { primaryContact: contact })),
    ).toBe("FIELD_FORBIDDEN");
    // Nothing was created by the rejected attempts.
    expect((await db.select({ n: count() }).from(client))[0].n).toBe(0);
    expect((await db.select({ n: count() }).from(clientContact))[0].n).toBe(0);
    // Without a contact, both can create.
    await makeClient(noContacts.actor);
    await makeClient(noDetails.actor);
  });

  it("protected fields need edit access, even when empty values are not sent", async () => {
    const plain = await employeeWith(NO_FIELD_GRANTS);
    expect(
      await errorCode(makeClient(plain.actor, { internalNotes: "x" })),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(makeClient(plain.actor, { phone: "+44 20 7946 0958" })),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(makeClient(plain.actor, { address: "Somewhere" })),
    ).toBe("FIELD_FORBIDDEN");
    // Empty values write nothing.
    await makeClient(plain.actor, {
      internalNotes: "",
      phone: null,
      address: "",
    });
  });

  it("choosing another owner needs All scope and an active employee", async () => {
    const own = await employeeWith(withScope(FULL_CLIENT_GRANTS, "own"));
    const all = await employeeWith(FULL_CLIENT_GRANTS);
    const other = await employeeWith([], "Owner candidate");
    expect(
      await errorCode(makeClient(own.actor, { ownerUserId: other.user.id })),
    ).toBe("FORBIDDEN");
    const ok = await makeClient(all.actor, { ownerUserId: other.user.id });
    const [row] = await db
      .select()
      .from(client)
      .where(eq(client.id, ok.clientId));
    expect(row.ownerUserId).toBe(other.user.id);

    await deactivateEmployeeRow(other.user.id);
    expect(
      await errorCode(makeClient(all.actor, { ownerUserId: other.user.id })),
    ).toBe("CONFLICT");
    // A plain user without an employee record cannot own clients.
    const outsider = await createUser("No employee record");
    expect(
      await errorCode(makeClient(all.actor, { ownerUserId: outsider.id })),
    ).toBe("CONFLICT");
  });
});

describe("client codes", () => {
  it("are sequential, unique and never reused after a rollback", async () => {
    const a = await makeClient(ctx.superAdmin);
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query(
        "insert into client (type, name) values ('company', 'Rolled back')",
      );
      await tx.query("ROLLBACK");
    } finally {
      tx.release();
    }
    const b = await makeClient(ctx.superAdmin);
    expect(a.code).toBe("CL-00001");
    // CL-00002 was consumed by the rolled-back insert: a gap, never reused.
    expect(b.code).toBe("CL-00003");
  });

  it("continue past CL-99999 without truncation and sort numerically", async () => {
    await pool.query("select setval('client_code_seq', 99998)");
    const a = await makeClient(ctx.superAdmin, { name: "Boundary A" });
    const b = await makeClient(ctx.superAdmin, { name: "Boundary B" });
    const c = await makeClient(ctx.superAdmin, { name: "Boundary C" });
    expect([a.code, b.code, c.code]).toEqual([
      "CL-99999",
      "CL-100000",
      "CL-100001",
    ]);
    const { rows } = await listClients(ctx.superAdmin, { sort: "code" });
    expect(rows.map((r) => r.code)).toEqual([
      "CL-99999",
      "CL-100000",
      "CL-100001",
    ]);
    const desc = await listClients(ctx.superAdmin, {
      sort: "code",
      dir: "desc",
    });
    expect(desc.rows.map((r) => r.code)).toEqual([
      "CL-100001",
      "CL-100000",
      "CL-99999",
    ]);
  });

  it("stay unique under concurrent creation", async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        makeClient(ctx.superAdmin, { name: `Parallel ${i}` }),
      ),
    );
    const codes = results.map((r) => r.code);
    expect(new Set(codes).size).toBe(25);
    for (const c of codes) expect(c).toMatch(/^CL-\d{5}$/);
  });

  it("cannot be changed or supplied in a bad format", async () => {
    const a = await makeClient(ctx.superAdmin);
    const err = await pool
      .query("update client set code = 'CL-55555' where id = $1", [a.clientId])
      .catch((e) => e);
    expect(err.code).toBe("42501");
    const bad = await pool
      .query(
        "insert into client (code, type, name) values ('X-1', 'company', 'Bad code')",
      )
      .catch((e) => e);
    expect(bad.code).toBe("23514");
    const dup = await pool
      .query(
        "insert into client (code, type, name) values ($1, 'company', 'Dup code')",
        [a.code],
      )
      .catch((e) => e);
    expect(dup.code).toBe("23505");
  });
});

describe("update", () => {
  it("changes only the properties sent, with optimistic locking and an audit entry", async () => {
    const { clientId } = await makeClient(ctx.superAdmin, {
      industry: "Retail",
      website: "https://a.example.test",
    });
    const r = await updateClient(ctx.superAdmin, {
      clientId,
      expectedVersion: 1,
      name: "Renamed Synthetic",
      industry: "Wholesale",
    });
    expect(r).toEqual({ changed: true, version: 2 });
    const c = await getClient(ctx.superAdmin, clientId);
    expect(c).toMatchObject({
      name: "Renamed Synthetic",
      industry: "Wholesale",
      website: "https://a.example.test",
    });

    expect(
      await errorCode(
        updateClient(ctx.superAdmin, {
          clientId,
          expectedVersion: 1,
          name: "Stale",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await updateClient(ctx.superAdmin, {
        clientId,
        expectedVersion: 2,
        industry: "Wholesale",
      }),
    ).toEqual({ changed: false, version: 2 });

    const [entry] = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.action, "client.updated"),
          eq(auditLog.entityId, clientId),
        ),
      );
    expect(entry.before).toMatchObject({
      name: expect.any(String),
      industry: "Retail",
    });
    expect(entry.after).toEqual({
      name: "Renamed Synthetic",
      industry: "Wholesale",
    });
  });

  it("can clear optional fields", async () => {
    const { clientId } = await makeClient(ctx.superAdmin, {
      industry: "Retail",
      countryCode: "DE",
    });
    await updateClient(ctx.superAdmin, {
      clientId,
      expectedVersion: 1,
      industry: "",
      countryCode: null,
    });
    const c = await getClient(ctx.superAdmin, clientId);
    expect(c.industry).toBeNull();
    expect(c.countryCode).toBeNull();
  });

  it("rejects protected fields that are sent without edit access, even unchanged", async () => {
    const { clientId } = await makeClient(ctx.superAdmin, {
      phone: "+44 20 7946 0958",
    });
    const reader = await employeeWith([
      ...NO_FIELD_GRANTS,
      ["clients.fields.contact_details.read", null],
      ["clients.fields.internal_notes.read", null],
    ]);
    // Same value: still rejected, so the result cannot be used to guess it.
    expect(
      await errorCode(
        updateClient(reader.actor, {
          clientId,
          expectedVersion: 1,
          phone: "+44 20 7946 0958",
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(
        updateClient(reader.actor, {
          clientId,
          expectedVersion: 1,
          internalNotes: null,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      (
        await updateClient(reader.actor, {
          clientId,
          expectedVersion: 1,
          name: "Allowed",
        })
      ).changed,
    ).toBe(true);
  });

  it("keeps an inactive reference that is not changed, and rejects choosing one", async () => {
    const m1 = await makeMarketplace(ctx.superAdmin, "Market One");
    const m2 = await makeMarketplace(ctx.superAdmin, "Market Two");
    const { clientId } = await makeClient(ctx.superAdmin, {
      marketplaceId: m1,
      countryCode: "IT",
    });
    await setReferenceItemActive(ctx.superAdmin, {
      id: m1,
      expectedVersion: 1,
      active: false,
    });
    await setReferenceItemActive(ctx.superAdmin, {
      id: m2,
      expectedVersion: 1,
      active: false,
    });
    await setCountryActive(ctx.superAdmin, {
      code: "IT",
      expectedVersion: 1,
      active: false,
    });

    const r = await updateClient(ctx.superAdmin, {
      clientId,
      expectedVersion: 1,
      name: "Still fine",
      marketplaceId: m1,
      countryCode: "IT",
    });
    expect(r.changed).toBe(true);
    const c = await getClient(ctx.superAdmin, clientId);
    expect(c.marketplace).toMatchObject({ id: m1, active: false });
    expect(c.countryActive).toBe(false);
    expect(
      await errorCode(
        updateClient(ctx.superAdmin, {
          clientId,
          expectedVersion: 2,
          marketplaceId: m2,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("changing the owner needs update and All scope; the new owner must be an active employee", async () => {
    const own = await employeeWith(withScope(FULL_CLIENT_GRANTS, "own"));
    const { clientId } = await makeClient(own.actor);
    const target = await employeeWith([], "New owner");

    expect(
      await errorCode(
        updateClient(own.actor, {
          clientId,
          expectedVersion: 1,
          ownerUserId: target.user.id,
        }),
      ),
    ).toBe("FORBIDDEN");
    const viewAllNoUpdate = await employeeWith([["clients.view", "all"]]);
    expect(
      await errorCode(
        updateClient(viewAllNoUpdate.actor, {
          clientId,
          expectedVersion: 1,
          ownerUserId: target.user.id,
        }),
      ),
    ).toBe("FORBIDDEN");

    const all = await employeeWith(FULL_CLIENT_GRANTS);
    const inactive = await employeeWith([], "Inactive owner");
    await deactivateEmployeeRow(inactive.user.id);
    expect(
      await errorCode(
        updateClient(all.actor, {
          clientId,
          expectedVersion: 1,
          ownerUserId: inactive.user.id,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        updateClient(all.actor, {
          clientId,
          expectedVersion: 1,
          ownerUserId: null,
        }),
      ),
    ).toBe("CONFLICT");

    await updateClient(all.actor, {
      clientId,
      expectedVersion: 1,
      ownerUserId: target.user.id,
    });
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "client.owner_changed"));
    expect(entry.before).toMatchObject({
      ownerUserId: own.user.id,
      ownerName: own.user.name,
    });
    expect(entry.after).toMatchObject({
      ownerUserId: target.user.id,
      ownerName: target.user.name,
    });
    // The previous owner (Own scope) no longer sees the client.
    expect(await errorCode(getClient(own.actor, clientId))).toBe("NOT_FOUND");
  });
});

describe("possible duplicate names", () => {
  it("warns about same-name clients in scope and creates after confirmation", async () => {
    const first = await makeClient(ctx.superAdmin, { name: "Synthetic Twin" });
    const e = await errorOf(
      makeClient(ctx.superAdmin, { name: "synthetic TWIN" }),
    );
    expect(e.code).toBe("CONFLICT");
    expect(e.details).toMatchObject({
      reason: "possible_duplicate",
      duplicates: [
        {
          id: first.clientId,
          code: first.code,
          name: "Synthetic Twin",
          status: "active",
        },
      ],
    });
    const second = await makeClient(ctx.superAdmin, {
      name: "synthetic TWIN",
      confirmDuplicate: true,
    });
    expect(second.code).toBe("CL-00002");
  });

  it("never reveals clients outside the actor's scope", async () => {
    const other = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Other owner",
    );
    const hidden = await makeClient(other.actor, {
      name: "Hidden Synthetic Co",
    });

    // Renaming to the hidden name is silent: the actor sees no client with it.
    // (Done first, while the actor owns no client of that name.)
    const own = await employeeWith(withScope(FULL_CLIENT_GRANTS, "own"));
    const { clientId } = await makeClient(own.actor, { name: "Another" });
    const u = await updateClient(own.actor, {
      clientId,
      expectedVersion: 1,
      name: "HIDDEN synthetic co",
    });
    expect(u.changed).toBe(true);

    // Creating with the hidden name is silent too, for another own-scope user.
    const second = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Second owner",
    );
    const r = await makeClient(second.actor, { name: "Hidden Synthetic Co" });
    expect(r.clientId).not.toBe(hidden.clientId);

    // Once the actor has a visible twin, the warning lists only that one:
    // never the hidden client's id, code or name, and no count beyond scope.
    let err: AppError | undefined;
    try {
      await makeClient(second.actor, { name: "hidden synthetic co" });
    } catch (e) {
      err = e as AppError;
    }
    expect(err?.code).toBe("CONFLICT");
    const dups = (err?.details?.duplicates ?? []) as { id: string }[];
    expect(dups.map((d) => d.id)).toEqual([r.clientId]);
    expect(JSON.stringify(err?.details)).not.toContain(hidden.clientId);
    expect(JSON.stringify(err?.details)).not.toContain(hidden.code);
    expect(JSON.stringify(err?.details)).not.toContain(clientId);

    // Assigned scope behaves like Own here too.
    const assigned = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "assigned"),
    );
    await makeClient(assigned.actor, { name: "Hidden Synthetic Co" });
  });

  it("warns on rename to an existing name, but not when only the case changes", async () => {
    await makeClient(ctx.superAdmin, { name: "Existing Synthetic" });
    const { clientId } = await makeClient(ctx.superAdmin, {
      name: "Renamable",
    });
    expect(
      await errorCode(
        updateClient(ctx.superAdmin, {
          clientId,
          expectedVersion: 1,
          name: "existing synthetic",
        }),
      ),
    ).toBe("CONFLICT");
    await updateClient(ctx.superAdmin, {
      clientId,
      expectedVersion: 1,
      name: "RENAMABLE",
    });
  });
});
