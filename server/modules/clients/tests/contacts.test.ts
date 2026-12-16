// Client contacts: multiple contacts, primary rules, duplicates, field
// permissions, scope, archived clients, concurrency and database rules.
import { and, eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import { AppError } from "@/server/core/authz/errors";
import {
  archiveClient,
  getClient,
} from "@/server/modules/clients/client-service";
import {
  addContact,
  deactivateContact,
  reactivateContact,
  setPrimaryContact,
  updateContact,
} from "@/server/modules/clients/contact-service";
import { clientContact } from "@/server/modules/clients/schema";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { waitUntilBlocked } from "@/test/locks";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import {
  FULL_CLIENT_GRANTS,
  NO_FIELD_GRANTS,
  employeeWith,
  makeClient,
  withScope,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

const open: PoolClient[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
});

/** The backend waiting on a lock held by `holderPid`; fails after ~5 seconds. */
async function backendBlockedBy(holderPid: number): Promise<number> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await pool.query<{ pid: number }>(
      "select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [holderPid],
    );
    if (rows[0]) return rows[0].pid;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`No backend became blocked by ${holderPid}`);
}

async function connection() {
  const c = await pool.connect();
  open.push(c);
  await assertConnectedToTestDatabase((q) => c.query(q));
  return c;
}

async function contactsOf(clientId: string) {
  return db
    .select()
    .from(clientContact)
    .where(eq(clientContact.clientId, clientId))
    .orderBy(clientContact.createdAt);
}

async function primaries(clientId: string) {
  return (await contactsOf(clientId)).filter((c) => c.isPrimary);
}

async function versionOf(contactId: string) {
  const [r] = await db
    .select({ version: clientContact.version })
    .from(clientContact)
    .where(eq(clientContact.id, contactId));
  return r.version;
}

describe("multiple contacts and the primary contact", () => {
  it("the first active contact becomes primary; later ones do not", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const b = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact B",
      phone: "+44 20 7946 0001",
    });
    const c = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact C",
      email: "C@Example.Test",
    });
    expect([a.isPrimary, b.isPrimary, c.isPrimary]).toEqual([
      true,
      false,
      false,
    ]);
    const rows = await contactsOf(clientId);
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.id === c.contactId)?.email).toBe(
      "c@example.test",
    );
  });

  it("changing the primary moves the flag and records the change", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const b = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact B",
      email: "b@example.test",
    });
    await setPrimaryContact(ctx.superAdmin, {
      contactId: b.contactId,
      expectedVersion: 1,
    });
    expect((await primaries(clientId)).map((p) => p.id)).toEqual([b.contactId]);
    // Stale version of A (its version was bumped when it lost the flag).
    expect(
      await errorCode(
        setPrimaryContact(ctx.superAdmin, {
          contactId: a.contactId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("CONFLICT");
    await setPrimaryContact(ctx.superAdmin, {
      contactId: a.contactId,
      expectedVersion: await versionOf(a.contactId),
    });
    expect((await primaries(clientId)).map((p) => p.id)).toEqual([a.contactId]);
    const entries = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.action, "client.primary_contact_changed"),
          eq(auditLog.entityId, clientId),
        ),
      );
    expect(entries).toHaveLength(2);
  });

  it("an inactive contact cannot be made primary", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const b = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact B",
      email: "b@example.test",
    });
    await deactivateContact(ctx.superAdmin, {
      contactId: b.contactId,
      expectedVersion: 1,
    });
    expect(
      await errorCode(
        setPrimaryContact(ctx.superAdmin, {
          contactId: b.contactId,
          expectedVersion: 2,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("deactivating the primary requires an active successor while others remain", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const b = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact B",
      email: "b@example.test",
    });
    const c = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact C",
      email: "c@example.test",
    });
    await deactivateContact(ctx.superAdmin, {
      contactId: c.contactId,
      expectedVersion: 1,
    });

    expect(
      await errorCode(
        deactivateContact(ctx.superAdmin, {
          contactId: a.contactId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("VALIDATION");
    // An inactive contact is not a valid successor.
    expect(
      await errorCode(
        deactivateContact(ctx.superAdmin, {
          contactId: a.contactId,
          expectedVersion: 1,
          successorContactId: c.contactId,
        }),
      ),
    ).toBe("VALIDATION");
    const r = await deactivateContact(ctx.superAdmin, {
      contactId: a.contactId,
      expectedVersion: 1,
      successorContactId: b.contactId,
    });
    expect(r.successorContactId).toBe(b.contactId);
    expect((await primaries(clientId)).map((p) => p.id)).toEqual([b.contactId]);

    // The last active contact may be deactivated: no primary remains.
    await deactivateContact(ctx.superAdmin, {
      contactId: b.contactId,
      expectedVersion: await versionOf(b.contactId),
    });
    expect(await primaries(clientId)).toEqual([]);

    // Reactivating when there is no primary makes that contact primary.
    const re = await reactivateContact(ctx.superAdmin, {
      contactId: c.contactId,
      expectedVersion: await versionOf(c.contactId),
    });
    expect(re.isPrimary).toBe(true);
    const re2 = await reactivateContact(ctx.superAdmin, {
      contactId: a.contactId,
      expectedVersion: await versionOf(a.contactId),
    });
    expect(re2.isPrimary).toBe(false);
  });
});

describe("duplicates", () => {
  it("rejects the same email within one client, including inactive contacts, ignoring case", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "same@example.test",
    });
    expect(
      await errorCode(
        addContact(ctx.superAdmin, {
          clientId,
          name: "Other",
          email: "SAME@example.test",
        }),
      ),
    ).toBe("CONFLICT");
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact B",
      email: "b@example.test",
    });
    await deactivateContact(ctx.superAdmin, {
      contactId: a.contactId,
      expectedVersion: 1,
      successorContactId: (await contactsOf(clientId))[1].id,
    });
    let err: AppError | undefined;
    try {
      await addContact(ctx.superAdmin, {
        clientId,
        name: "Again",
        email: "same@example.test",
      });
    } catch (e) {
      err = e as AppError;
    }
    expect(err?.code).toBe("CONFLICT");
    expect(err?.details).toMatchObject({
      existingContactId: a.contactId,
      existingStatus: "inactive",
    });
    // Editing another contact to that email is rejected too.
    const b = (await contactsOf(clientId))[1];
    expect(
      await errorCode(
        updateContact(ctx.superAdmin, {
          contactId: b.id,
          expectedVersion: b.version,
          email: "same@example.test",
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("allows the same email under different clients", async () => {
    const one = await makeClient(ctx.superAdmin, { name: "Synthetic One" });
    const two = await makeClient(ctx.superAdmin, { name: "Synthetic Two" });
    await addContact(ctx.superAdmin, {
      clientId: one.clientId,
      name: "Shared Person",
      email: "shared@example.test",
    });
    await addContact(ctx.superAdmin, {
      clientId: two.clientId,
      name: "Shared Person",
      email: "shared@example.test",
    });
    const rows = await db
      .select()
      .from(clientContact)
      .where(eq(clientContact.email, "shared@example.test"));
    expect(rows).toHaveLength(2);
  });

  it("phone-only contacts: same person and number is a duplicate, a shared company number is not", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Front Desk",
      phone: "+44 20 7946 0000",
    });
    expect(
      await errorCode(
        addContact(ctx.superAdmin, {
          clientId,
          name: "front desk",
          phone: "+44 (20) 7946-0000",
        }),
      ),
    ).toBe("CONFLICT");
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Another Person",
      phone: "+44 20 7946 0000",
    });
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Front Desk",
      phone: "+44 20 7946 0000",
      email: "desk@example.test",
    });
    expect(await contactsOf(clientId)).toHaveLength(3);
  });

  it("needs an email address or a phone number", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    expect(
      await errorCode(addContact(ctx.superAdmin, { clientId, name: "Nobody" })),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        addContact(ctx.superAdmin, {
          clientId,
          name: "Bad",
          email: "not-an-email",
        }),
      ),
    ).toBe("VALIDATION");
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Has Email",
      email: "e@example.test",
    });
    expect(
      await errorCode(
        updateContact(ctx.superAdmin, {
          contactId: a.contactId,
          expectedVersion: 1,
          email: "",
        }),
      ),
    ).toBe("VALIDATION");
  });
});

describe("editing", () => {
  it("is partial and audited", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
      jobTitle: "Buyer",
    });
    await updateContact(ctx.superAdmin, {
      contactId: a.contactId,
      expectedVersion: 1,
      jobTitle: "Head Buyer",
    });
    const [row] = await db
      .select()
      .from(clientContact)
      .where(eq(clientContact.id, a.contactId));
    expect(row).toMatchObject({
      name: "Contact A",
      email: "a@example.test",
      jobTitle: "Head Buyer",
      version: 2,
    });
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "client.contact_updated"));
    expect(entry.entityId).toBe(clientId);
    expect(entry.before).toEqual({ contactId: a.contactId, jobTitle: "Buyer" });
    expect(entry.after).toEqual({
      contactId: a.contactId,
      jobTitle: "Head Buyer",
    });
  });

  it("without contact-detail access, only the job title can change", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const limited = await employeeWith(NO_FIELD_GRANTS);
    expect(
      await errorCode(
        addContact(limited.actor, {
          clientId,
          name: "New",
          email: "n@example.test",
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(
        updateContact(limited.actor, {
          contactId: a.contactId,
          expectedVersion: 1,
          email: "a@example.test",
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    // Job title changes work; sending the unchanged name (as the form does) is fine.
    await updateContact(limited.actor, {
      contactId: a.contactId,
      expectedVersion: 1,
      name: "Contact A",
      jobTitle: "Buyer",
    });
    // A rename needs contact_details.read (see the next block).
    expect(
      await errorCode(
        updateContact(limited.actor, {
          contactId: a.contactId,
          expectedVersion: 2,
          name: "Renamed A",
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
  });
});

describe("renaming cannot reveal hidden phone numbers", () => {
  async function refusal(p: Promise<unknown>) {
    try {
      await p;
    } catch (e) {
      const err = e as AppError;
      return { code: err.code, message: err.message, details: err.details };
    }
    return null;
  }

  it("without contact_details.read, a rename is refused the same way whether or not the hidden numbers match", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const shared = "+44 20 7946 0100";
    // Two phone-only contacts with the same number, and one with another number.
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Desk Person",
      phone: shared,
    });
    const same = await addContact(ctx.superAdmin, {
      clientId,
      name: "Same Number",
      phone: shared,
    });
    const other = await addContact(ctx.superAdmin, {
      clientId,
      name: "Other Number",
      phone: "+44 20 7946 0200",
    });
    const limited = await employeeWith(NO_FIELD_GRANTS);

    const matching = await refusal(
      updateContact(limited.actor, {
        contactId: same.contactId,
        expectedVersion: 1,
        name: "Desk Person",
      }),
    );
    const notMatching = await refusal(
      updateContact(limited.actor, {
        contactId: other.contactId,
        expectedVersion: 1,
        name: "Desk Person",
      }),
    );
    expect(matching).toEqual({
      code: "FIELD_FORBIDDEN",
      message: "Changing a contact's name needs access to contact details.",
      details: { field: "name" },
    });
    expect(notMatching).toEqual(matching);

    // Same answer for a contact that has an email (no hint about email presence).
    const withEmail = await addContact(ctx.superAdmin, {
      clientId,
      name: "Has Email",
      email: "has.email@example.test",
    });
    expect(
      await refusal(
        updateContact(limited.actor, {
          contactId: withEmail.contactId,
          expectedVersion: 1,
          name: "New Name",
        }),
      ),
    ).toEqual(matching);

    // Nothing changed.
    const names = (await contactsOf(clientId)).map((c) => c.name).sort();
    expect(names).toEqual([
      "Desk Person",
      "Has Email",
      "Other Number",
      "Same Number",
    ]);
  });

  it("with read access (no edit), renames work and duplicates are reported as before", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const shared = "+44 20 7946 0300";
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Desk Person",
      phone: shared,
    });
    const same = await addContact(ctx.superAdmin, {
      clientId,
      name: "Same Number",
      phone: shared,
    });
    const reader = await employeeWith([
      ...NO_FIELD_GRANTS,
      ["clients.fields.contact_details.read", null],
    ]);
    expect(
      await errorCode(
        updateContact(reader.actor, {
          contactId: same.contactId,
          expectedVersion: 1,
          name: "Desk Person",
        }),
      ),
    ).toBe("CONFLICT");
    await updateContact(reader.actor, {
      contactId: same.contactId,
      expectedVersion: 1,
      name: "Front Desk",
    });
    const [row] = await db
      .select()
      .from(clientContact)
      .where(eq(clientContact.id, same.contactId));
    expect(row.name).toBe("Front Desk");
  });
});

describe("permissions and scope", () => {
  it("contact changes need clients.manage_contacts", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const editor = await employeeWith(
      FULL_CLIENT_GRANTS.filter(([k]) => k !== "clients.manage_contacts"),
    );
    expect(
      await errorCode(
        addContact(editor.actor, {
          clientId,
          name: "Extra Contact",
          email: "x@example.test",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        updateContact(editor.actor, {
          contactId: a.contactId,
          expectedVersion: 1,
          name: "Renamed Contact",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        setPrimaryContact(editor.actor, {
          contactId: a.contactId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        deactivateContact(editor.actor, {
          contactId: a.contactId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("contacts of an out-of-scope client are not found, like missing ones", async () => {
    const owner = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Owner",
    );
    const { clientId } = await makeClient(owner.actor);
    const a = await addContact(owner.actor, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    for (const scope of ["own", "assigned"] as const) {
      const outsider = await employeeWith(
        withScope(FULL_CLIENT_GRANTS, scope),
        "Outsider",
      );
      expect(
        await errorCode(
          addContact(outsider.actor, {
            clientId,
            name: "Extra Contact",
            email: "x@example.test",
          }),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(
          updateContact(outsider.actor, {
            contactId: a.contactId,
            expectedVersion: 1,
            name: "Renamed Contact",
          }),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(
          setPrimaryContact(outsider.actor, {
            contactId: a.contactId,
            expectedVersion: 1,
          }),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(
          deactivateContact(outsider.actor, {
            contactId: a.contactId,
            expectedVersion: 1,
          }),
        ),
      ).toBe("NOT_FOUND");
      expect(
        await errorCode(
          updateContact(outsider.actor, {
            contactId: "00000000-0000-4000-8000-000000000000",
            expectedVersion: 1,
            name: "Renamed Contact",
          }),
        ),
      ).toBe("NOT_FOUND");
    }
  });

  it("contacts of an archived client are read-only", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const b = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact B",
      email: "b@example.test",
    });
    await archiveClient(ctx.superAdmin, { clientId, expectedVersion: 1 });
    expect(
      await errorCode(
        addContact(ctx.superAdmin, {
          clientId,
          name: "Extra Contact",
          email: "x@example.test",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        updateContact(ctx.superAdmin, {
          contactId: a.contactId,
          expectedVersion: 1,
          name: "Renamed Contact",
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        setPrimaryContact(ctx.superAdmin, {
          contactId: b.contactId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        deactivateContact(ctx.superAdmin, {
          contactId: a.contactId,
          expectedVersion: 1,
          successorContactId: b.contactId,
        }),
      ),
    ).toBe("CONFLICT");
    // The database refuses too, for any connection that is not the owner bypassing triggers.
    const err = await pool
      .query("update client_contact set job_title = 'x' where id = $1", [
        a.contactId,
      ])
      .catch((e) => e);
    expect(err.code).toBe("42501");
    const c = await getClient(ctx.superAdmin, clientId);
    expect(c.contacts).toHaveLength(2);
  });
});

describe("concurrency (parent client row lock)", () => {
  it("concurrent first contacts produce exactly one primary", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        addContact(ctx.superAdmin, {
          clientId,
          name: `Parallel ${i}`,
          email: `p${i}@example.test`,
        }),
      ),
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(await contactsOf(clientId)).toHaveLength(8);
    expect(await primaries(clientId)).toHaveLength(1);
  });

  it("concurrent primary changes leave exactly one primary", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      ids.push(
        (
          await addContact(ctx.superAdmin, {
            clientId,
            name: `C${i}`,
            email: `c${i}@example.test`,
          })
        ).contactId,
      );
    }
    const versions = await Promise.all(ids.map(versionOf));
    const results = await Promise.allSettled(
      ids.slice(1).map((id, i) =>
        setPrimaryContact(ctx.superAdmin, {
          contactId: id,
          expectedVersion: versions[i + 1],
        }),
      ),
    );
    for (const r of results) {
      if (r.status === "rejected")
        expect((r.reason as AppError).code).toBe("CONFLICT");
    }
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    expect(await primaries(clientId)).toHaveLength(1);
  });

  it("deactivating the primary while another contact is made primary never breaks the rule", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { clientId } = await makeClient(ctx.superAdmin, {
        name: `Race ${round}`,
      });
      const a = await addContact(ctx.superAdmin, {
        clientId,
        name: "Contact A",
        email: "a@example.test",
      });
      const b = await addContact(ctx.superAdmin, {
        clientId,
        name: "Contact B",
        email: "b@example.test",
      });
      const c = await addContact(ctx.superAdmin, {
        clientId,
        name: "Contact C",
        email: "c@example.test",
      });
      const results = await Promise.allSettled([
        deactivateContact(ctx.superAdmin, {
          contactId: a.contactId,
          expectedVersion: 1,
          successorContactId: b.contactId,
        }),
        setPrimaryContact(ctx.superAdmin, {
          contactId: c.contactId,
          expectedVersion: 1,
        }),
        addContact(ctx.superAdmin, {
          clientId,
          name: "Contact D",
          email: "d@example.test",
        }),
      ]);
      for (const r of results) {
        if (r.status === "rejected")
          expect((r.reason as AppError).code).toBe("CONFLICT");
      }
      const rows = await contactsOf(clientId);
      const active = rows.filter((r) => r.status === "active");
      const prim = rows.filter((r) => r.isPrimary);
      expect(prim).toHaveLength(1);
      expect(prim[0].status).toBe("active");
      expect(active.length).toBeGreaterThan(0);
    }
  });

  it("a contact change waits while another transaction holds the client row", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const holder = await connection();
    const { rows } = await holder.query<{ pid: number }>(
      "select pg_backend_pid() as pid",
    );
    const holderPid = rows[0].pid;
    await holder.query("BEGIN");
    await holder.query("select id from client where id = $1 for update", [
      clientId,
    ]);
    let done = false;
    const pending = addContact(ctx.superAdmin, {
      clientId,
      name: "Waiter",
      email: "w@example.test",
    }).then((r) => {
      done = true;
      return r;
    });
    // The service runs on another pool connection; find the backend that the
    // holder blocks, then confirm it is waiting on a lock.
    await waitUntilBlocked(await backendBlockedBy(holderPid));
    expect(done).toBe(false);
    await holder.query("COMMIT");
    const r = await pending;
    expect(r.isPrimary).toBe(true);
    expect(await primaries(clientId)).toHaveLength(1);
  });
});

describe("database rules", () => {
  it("enforce one primary, primary-is-active, no deletion and no moving between clients", async () => {
    const one = await makeClient(ctx.superAdmin, { name: "DB One" });
    const two = await makeClient(ctx.superAdmin, { name: "DB Two" });
    const a = await addContact(ctx.superAdmin, {
      clientId: one.clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    await addContact(ctx.superAdmin, {
      clientId: one.clientId,
      name: "Contact B",
      email: "b@example.test",
    });

    const second = await pool
      .query(
        "insert into client_contact (client_id, name, email, is_primary) values ($1, 'X', 'x@example.test', true)",
        [one.clientId],
      )
      .catch((e) => e);
    expect(second.code).toBe("23505");

    const inactivePrimary = await pool
      .query(
        "update client_contact set status = 'inactive', deactivated_at = now() where id = $1",
        [a.contactId],
      )
      .catch((e) => e);
    expect(inactivePrimary.code).toBe("23514");

    const del = await pool
      .query("delete from client_contact where id = $1", [a.contactId])
      .catch((e) => e);
    expect(del.code).toBe("42501");
    const move = await pool
      .query("update client_contact set client_id = $1 where id = $2", [
        two.clientId,
        a.contactId,
      ])
      .catch((e) => e);
    expect(move.code).toBe("42501");

    const unreachable = await pool
      .query(
        "insert into client_contact (client_id, name) values ($1, 'Nobody')",
        [one.clientId],
      )
      .catch((e) => e);
    expect(unreachable.code).toBe("23514");
    const upper = await pool
      .query(
        "insert into client_contact (client_id, name, email) values ($1, 'Upper', 'UP@example.test')",
        [one.clientId],
      )
      .catch((e) => e);
    expect(upper.code).toBe("23514");
  });

  it("the deferred trigger rejects a commit that leaves active contacts without a primary", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const c = await connection();
    await c.query("BEGIN");
    await c.query(
      "update client_contact set is_primary = false where client_id = $1",
      [clientId],
    );
    const err = await c.query("COMMIT").catch((e) => e);
    expect(err.code).toBe("23514");
    expect(await primaries(clientId)).toHaveLength(1);
  });

  it("moving the primary flag inside one transaction is allowed", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const a = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact A",
      email: "a@example.test",
    });
    const b = await addContact(ctx.superAdmin, {
      clientId,
      name: "Contact B",
      email: "b@example.test",
    });
    const c = await connection();
    await c.query("BEGIN");
    await c.query(
      "update client_contact set is_primary = false where id = $1",
      [a.contactId],
    );
    await c.query("update client_contact set is_primary = true where id = $1", [
      b.contactId,
    ]);
    await c.query("COMMIT");
    expect((await primaries(clientId)).map((p) => p.id)).toEqual([b.contactId]);
  });
});
