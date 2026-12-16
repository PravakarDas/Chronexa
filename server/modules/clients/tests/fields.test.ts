// Field-level protection: internal notes and contact details are never
// returned, searched, sorted on or exported without the matching field
// permission; note text never reaches the audit log; the global audit view
// and CSV respect client scope and field rules.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import {
  exportAuditCsv,
  listAuditEntries,
} from "@/server/modules/audit/service";
import { listClientActivity } from "@/server/modules/clients/activity-service";
import {
  createClient,
  getClient,
  listClients,
  updateClient,
} from "@/server/modules/clients/client-service";
import {
  addContact,
  updateContact,
} from "@/server/modules/clients/contact-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { FULL_CLIENT_GRANTS, employeeWith, withScope } from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

const NOTE = "Synthetic confidential note 7f3a: discount negotiation";
const CLIENT_PHONE = "+44 20 7946 0999";
const ADDRESS = "1 Synthetic Street, Testville";
const EMAIL = "hidden.person@example.test";
const CONTACT_PHONE = "+44 20 7946 0777";

const VIEW_ONLY = [
  ["clients.view", "all"],
  ["clients.view_activity", "all"],
  ["audit.view", "all"],
  ["audit.export", "all"],
] as const;

async function seeded() {
  const c = await createClient(ctx.superAdmin, {
    type: "company",
    name: "Protected Fields Ltd",
    phone: CLIENT_PHONE,
    address: ADDRESS,
    internalNotes: NOTE,
    primaryContact: {
      name: "Hidden Person",
      email: EMAIL,
      phone: CONTACT_PHONE,
    },
  });
  return c;
}

function blob(x: unknown) {
  return JSON.stringify(x);
}

function assertNoSecrets(x: unknown) {
  const s = blob(x);
  for (const secret of [NOTE, CLIENT_PHONE, ADDRESS, EMAIL, CONTACT_PHONE]) {
    expect(s).not.toContain(secret);
  }
}

describe("reads", () => {
  it("detail and contacts omit protected values without read access", async () => {
    const { clientId } = await seeded();
    const viewer = await employeeWith(VIEW_ONLY);
    const d = await getClient(viewer.actor, clientId);
    assertNoSecrets(d);
    expect(d.internalNotes).toBeUndefined();
    expect(d.phone).toBeUndefined();
    expect(d.address).toBeUndefined();
    expect(d.contacts[0].name).toBe("Hidden Person");
    expect(d.contacts[0].email).toBeUndefined();
    expect(d.contacts[0].phone).toBeUndefined();
    expect(d.fields).toEqual({
      notesRead: false,
      notesEdit: false,
      contactRead: false,
      contactEdit: false,
    });
  });

  it("each group is granted separately", async () => {
    const { clientId } = await seeded();
    const notes = await employeeWith([
      ...VIEW_ONLY,
      ["clients.fields.internal_notes.read", null],
    ]);
    const dn = await getClient(notes.actor, clientId);
    expect(dn.internalNotes).toBe(NOTE);
    expect(dn.contacts[0].email).toBeUndefined();

    const contacts = await employeeWith([
      ...VIEW_ONLY,
      ["clients.fields.contact_details.read", null],
    ]);
    const dc = await getClient(contacts.actor, clientId);
    expect(dc.internalNotes).toBeUndefined();
    expect(dc.phone).toBe(CLIENT_PHONE);
    expect(dc.contacts[0].email).toBe(EMAIL);
  });

  it("list rows omit primary-contact email and phone without read access", async () => {
    await seeded();
    const viewer = await employeeWith(VIEW_ONLY);
    const r = await listClients(viewer.actor);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].primaryContactName).toBe("Hidden Person");
    expect(r.rows[0].primaryContactEmail).toBeUndefined();
    assertNoSecrets(r);
  });
});

describe("search does not disclose protected values", () => {
  it("email and phone match only for contact-detail readers; counts agree", async () => {
    await seeded();
    const viewer = await employeeWith(VIEW_ONLY);
    const reader = await employeeWith([
      ...VIEW_ONLY,
      ["clients.fields.contact_details.read", null],
    ]);
    for (const term of ["hidden.person@", "7946 0777", "7946 0999"]) {
      const v = await listClients(viewer.actor, { search: term });
      expect(v.total).toBe(0);
      expect(v.rows).toEqual([]);
      const r = await listClients(reader.actor, { search: term });
      expect(r.total).toBe(1);
    }
    // Contact names are not protected.
    expect(
      (await listClients(viewer.actor, { search: "Hidden Person" })).total,
    ).toBe(1);
  });

  it("note text is never searchable, even for note readers", async () => {
    await seeded();
    expect((await listClients(ctx.superAdmin, { search: "7f3a" })).total).toBe(
      0,
    );
  });
});

describe("writes", () => {
  it("sending a protected field without edit access is refused, even unchanged", async () => {
    const { clientId } = await seeded();
    const editor = await employeeWith(
      FULL_CLIENT_GRANTS.filter(([k]) => !k.includes(".fields.")),
    );
    expect(
      await errorCode(
        updateClient(editor.actor, {
          clientId,
          expectedVersion: 1,
          internalNotes: NOTE,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(
        updateClient(editor.actor, {
          clientId,
          expectedVersion: 1,
          phone: CLIENT_PHONE,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(
        updateClient(editor.actor, {
          clientId,
          expectedVersion: 1,
          address: null,
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    await updateClient(editor.actor, {
      clientId,
      expectedVersion: 1,
      industry: "Retail",
    });
  });

  it("a create form with a primary contact needs manage_contacts and contact-detail edit access", async () => {
    const noContacts = await employeeWith(
      FULL_CLIENT_GRANTS.filter(([k]) => k !== "clients.manage_contacts"),
    );
    expect(
      await errorCode(
        createClient(noContacts.actor, {
          type: "company",
          name: "Sneaky Contact Ltd",
          primaryContact: { name: "Someone", email: "someone@example.test" },
        }),
      ),
    ).toBe("FORBIDDEN");
    const noFields = await employeeWith(
      FULL_CLIENT_GRANTS.filter(([k]) => !k.includes(".fields.")),
    );
    expect(
      await errorCode(
        createClient(noFields.actor, {
          type: "company",
          name: "Sneaky Contact Ltd",
          primaryContact: { name: "Someone", email: "someone@example.test" },
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    expect(
      await errorCode(
        createClient(noFields.actor, {
          type: "company",
          name: "Sneaky Notes Ltd",
          internalNotes: "x",
        }),
      ),
    ).toBe("FIELD_FORBIDDEN");
    // Nothing was created by the refused attempts.
    expect((await listClients(ctx.superAdmin, { status: "all" })).total).toBe(
      0,
    );
  });
});

describe("audit history", () => {
  it("never stores note text, only that notes changed", async () => {
    const { clientId } = await seeded();
    await updateClient(ctx.superAdmin, {
      clientId,
      expectedVersion: 1,
      internalNotes: `${NOTE} (edited)`,
    });
    await updateClient(ctx.superAdmin, {
      clientId,
      expectedVersion: 2,
      internalNotes: null,
    });
    const rows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, clientId));
    expect(blob(rows)).not.toContain("7f3a");
    const updates = rows.filter((r) => r.action === "client.updated");
    expect(updates).toHaveLength(2);
    for (const u of updates) {
      expect(u.after).toEqual({ internalNotesChanged: true });
      expect(Object.keys(u.before ?? {})).not.toContain("internalNotes");
    }
    const created = rows.find((r) => r.action === "client.created");
    expect(created?.after).toMatchObject({ internalNotesChanged: true });
  });

  it("client activity masks contact details without read access", async () => {
    const { clientId } = await seeded();
    const [contact] = (await getClient(ctx.superAdmin, clientId)).contacts;
    await updateContact(ctx.superAdmin, {
      contactId: contact.id,
      expectedVersion: contact.version,
      email: "changed.person@example.test",
    });
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Second Person",
      email: "second@example.test",
    });
    const viewer = await employeeWith(VIEW_ONLY);
    const a = await listClientActivity(viewer.actor, { clientId });
    expect(a.total).toBeGreaterThanOrEqual(4);
    assertNoSecrets(a);
    expect(blob(a)).not.toContain("changed.person@");
    expect(blob(a)).not.toContain("second@example.test");
    // Readers see them.
    const reader = await employeeWith([
      ...VIEW_ONLY,
      ["clients.fields.contact_details.read", null],
    ]);
    expect(
      blob(await listClientActivity(reader.actor, { clientId })),
    ).toContain("second@example.test");
  });

  it("the global audit list and CSV mask contact details", async () => {
    const { clientId } = await seeded();
    const viewer = await employeeWith(VIEW_ONLY);
    const list = await listAuditEntries(viewer.actor, { entityId: clientId });
    expect(list.rows.length).toBeGreaterThanOrEqual(2);
    assertNoSecrets(list);
    const csv = await exportAuditCsv(viewer.actor, { entityId: clientId });
    expect(csv.rowCount).toBe(list.total);
    for (const secret of [NOTE, CLIENT_PHONE, ADDRESS, EMAIL, CONTACT_PHONE]) {
      expect(csv.csv).not.toContain(secret);
    }
    const reader = await employeeWith([
      ...VIEW_ONLY,
      ["clients.fields.contact_details.read", null],
    ]);
    expect(
      (await exportAuditCsv(reader.actor, { entityId: clientId })).csv,
    ).toContain(EMAIL);
  });

  it("the global audit view never shows clients outside the viewer's client scope", async () => {
    const owner = await employeeWith(
      withScope(FULL_CLIENT_GRANTS, "own"),
      "Owner Person",
    );
    const mine = await createClient(owner.actor, {
      type: "company",
      name: "Mine Ltd",
    });
    const { clientId: hidden } = await seeded();

    // Own-scope client viewer with global audit access.
    const ownAudit = await employeeWith(
      [
        ...withScope(FULL_CLIENT_GRANTS, "own"),
        ["audit.view", "all"],
        ["audit.export", "all"],
      ],
      "Own Auditor",
    );
    await updateClient(ctx.superAdmin, {
      clientId: mine.clientId,
      expectedVersion: 1,
      ownerUserId: ownAudit.user.id,
    });
    const seen = (
      await listAuditEntries(ownAudit.actor, { entityType: "client" })
    ).rows.map((r) => r.entityId);
    expect(seen).toContain(mine.clientId);
    expect(seen).not.toContain(hidden);
    const csv = await exportAuditCsv(ownAudit.actor, { entityType: "client" });
    expect(csv.csv).not.toContain(hidden);
    expect(csv.csv).toContain(mine.clientId);

    // audit.view alone (no clients.view) hides every client entry, totals included.
    const auditOnly = await employeeWith([["audit.view", "all"]], "Audit Only");
    const none = await listAuditEntries(auditOnly.actor, {
      entityType: "client",
    });
    expect(none.total).toBe(0);
    expect(none.rows).toEqual([]);
    // Other entity types stay visible.
    expect((await listAuditEntries(auditOnly.actor)).total).toBeGreaterThan(0);

    // Super Admin still sees everything.
    const all = (
      await listAuditEntries(ctx.superAdmin, { entityType: "client" })
    ).rows.map((r) => r.entityId);
    expect(all).toEqual(expect.arrayContaining([mine.clientId, hidden]));
  });
});
