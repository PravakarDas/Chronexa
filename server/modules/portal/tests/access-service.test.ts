// Phase 13.2: staff-side portal management. Client creation with the portal,
// authorised emails, the activation email, audit and isolation between
// companies. Synthetic data only; mail goes to an in-memory outbox.
import { and, asc, eq, like } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { listClientActivity } from "@/server/modules/clients/activity-service";
import {
  archiveClient,
  createClient,
  deactivateClient,
  restoreClient,
  updateClient,
} from "@/server/modules/clients/client-service";
import {
  addContact,
  updateContact,
} from "@/server/modules/clients/contact-service";
import { client, clientContact } from "@/server/modules/clients/schema";
import {
  FULL_CLIENT_GRANTS,
  employeeWith,
  makeClient,
} from "@/server/modules/clients/tests/helpers";
import {
  MAX_RESENDS_PER_HOUR,
  addPortalAccess,
  deactivatePortalAccess,
  disablePortal,
  enablePortal,
  getClientPortal,
  reactivatePortalAccess,
  removePortalAccess,
  resendActivationEmail,
} from "@/server/modules/portal/access-service";
import { deliverActivationEmail } from "@/server/modules/portal/grant-service";
import { portalAccess, portalIdentity } from "@/server/modules/portal/schema";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { installOutbox } from "@/test/mail";

type Grants = ReadonlyArray<readonly [string, Scope | null]>;
const MANAGER: Grants = [
  ...FULL_CLIENT_GRANTS,
  ["portal.view", null],
  ["portal.manage_access", null],
];
const SUBJECT = "Your Chronexa Client Portal is now available";
const FIRST = "first@client.test";

const outbox = installOutbox();
let ctx: Awaited<ReturnType<typeof setupAccess>>;
let boss: Actor;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  await setModuleEnabled(ctx.superAdmin, {
    moduleKey: "portal",
    enabled: true,
  });
  boss = (await employeeWith(MANAGER, "Portal Manager")).actor;
});

const contact = (email: string | null, phone: string | null = null) => ({
  name: "Synthetic Contact",
  email,
  phone,
  jobTitle: null,
});

/** A client whose portal was enabled while creating it. */
async function portalClient(email = FIRST, over: Record<string, unknown> = {}) {
  return makeClient(boss, {
    primaryContact: contact(email),
    enablePortal: true,
    ...over,
  });
}

const clientRow = async (id: string) =>
  (await db.select().from(client).where(eq(client.id, id)))[0];
const identities = () => db.select().from(portalIdentity);
const tab = (clientId: string, actor = boss) =>
  getClientPortal(actor, clientId);
/** The reference an action needs for one email of a client. */
async function refOf(clientId: string, email = FIRST) {
  const a = (await tab(clientId)).access.find((x) => x.email === email);
  if (!a) throw new Error("no such access");
  return { clientId, accessId: a.id, expectedVersion: a.version };
}
const statusOf = async (clientId: string, email = FIRST) =>
  (await tab(clientId)).access.find((x) => x.email === email)?.status;
const clientRef = async (clientId: string) => ({
  clientId,
  expectedVersion: (await clientRow(clientId)).version,
});
async function portalAudit(clientId: string) {
  return db
    .select()
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityId, clientId),
        like(auditLog.action, "client.portal%"),
      ),
    )
    .orderBy(asc(auditLog.occurredAt));
}

describe("client creation", () => {
  it("leaves the portal off unless it is chosen", async () => {
    const r = await makeClient(boss, { primaryContact: contact(FIRST) });
    expect(Object.keys(r).sort()).toEqual([
      "clientId",
      "code",
      "primaryContactId",
    ]);
    expect((await clientRow(r.clientId)).portalEnabled).toBe(false);
    expect(await identities()).toEqual([]);
    expect(await db.select().from(portalAccess)).toEqual([]);
    expect(outbox.messages).toEqual([]);
    expect(await portalAudit(r.clientId)).toEqual([]);
  });

  it("grants the primary contact's normalised email and sends one email", async () => {
    const r = await portalClient("  First@Client.TEST ");
    expect(r.portalEmailSent).toBe(true);
    expect((await clientRow(r.clientId)).portalEnabled).toBe(true);
    expect((await identities()).map((i) => i.email)).toEqual([FIRST]);
    const [row] = await db.select().from(portalAccess);
    expect(row).toMatchObject({
      clientId: r.clientId,
      clientContactId: r.primaryContactId,
      status: "active",
      grantedBy: boss.userId,
      activationEmailStatus: "sent",
      version: 1,
    });
    expect(row.activationEmailSentAt).not.toBeNull();
    expect(outbox.messages).toHaveLength(1);
    const entries = await portalAudit(r.clientId);
    // The first two share one transaction, and so one timestamp.
    expect(entries.map((e) => e.action).sort()).toEqual([
      "client.portal_access_granted",
      "client.portal_email_sent",
      "client.portal_enabled",
    ]);
    for (const e of entries) {
      expect(e).toMatchObject({
        actorUserId: boss.userId,
        actorType: "employee",
      });
    }
  });

  it("reuses the identity of an email that another client already uses", async () => {
    await portalClient();
    await portalClient();
    expect(await identities()).toHaveLength(1);
    expect(await db.select().from(portalAccess)).toHaveLength(2);
  });

  it("refuses a missing or invalid email and creates nothing", async () => {
    for (const primaryContact of [
      undefined,
      null,
      contact(null, "+44 20 7946 0958"),
      contact("not-an-email"),
    ]) {
      expect(
        await errorCode(
          makeClient(boss, { enablePortal: true, primaryContact }),
        ),
      ).toBe("VALIDATION");
    }
    expect(await db.select().from(client)).toEqual([]);
    expect(outbox.messages).toEqual([]);
  });

  it("refuses employees without portal.manage_access, and everyone while the module is off", async () => {
    const plain = await employeeWith([
      ...FULL_CLIENT_GRANTS,
      ["portal.view", null],
    ]);
    const input = { primaryContact: contact(FIRST), enablePortal: true };
    expect(await errorCode(makeClient(plain.actor, input))).toBe("FORBIDDEN");
    await setModuleEnabled(ctx.superAdmin, {
      moduleKey: "portal",
      enabled: false,
    });
    // `boss` still holds the old snapshot: the services re-read the module.
    expect(await errorCode(makeClient(boss, input))).not.toBe("OK");
    expect(await db.select().from(client)).toEqual([]);
  });

  it("rolls everything back when the grant fails", async () => {
    await pool.query(
      "alter table portal_access add constraint test_refuse_ck check (false) not valid",
    );
    try {
      expect(await errorCode(portalClient())).toBe("CONFLICT");
    } finally {
      await pool.query(
        "alter table portal_access drop constraint test_refuse_ck",
      );
    }
    expect(await db.select().from(client)).toEqual([]);
    expect(await db.select().from(clientContact)).toEqual([]);
    expect(await identities()).toEqual([]);
    expect(outbox.messages).toEqual([]);
  });

  it("keeps the client and the access when the email fails", async () => {
    outbox.failing = true;
    const r = await portalClient();
    expect(r.portalEmailSent).toBe(false);
    expect((await clientRow(r.clientId)).portalEnabled).toBe(true);
    const [a] = (await tab(r.clientId)).access;
    expect(a).toMatchObject({
      status: "active",
      activationEmailStatus: "failed",
      activationEmailSentAt: null,
    });
    const last = (await portalAudit(r.clientId)).at(-1);
    expect(last).toMatchObject({
      action: "client.portal_email_failed",
      after: { emailStatus: "failed", reason: "send_failed" },
    });
  });

  it("creates one client and sends one email on a double submission", async () => {
    const input = {
      type: "company",
      name: "Submitted Twice",
      primaryContact: contact(FIRST),
      enablePortal: true,
    };
    const codes = await Promise.all([
      errorCode(createClient(boss, input)),
      errorCode(createClient(boss, input)),
    ]);
    expect(codes.sort()).toEqual(["CONFLICT", "OK"]);
    expect(await db.select().from(client)).toHaveLength(1);
    expect(outbox.messages).toHaveLength(1);
  });
});

describe("activation email", () => {
  it("names the company and the portal address, with no token or password link", async () => {
    await portalClient(FIRST, { name: "Smith & Sons Ltd" });
    const m = outbox.last();
    const url = `${process.env.BETTER_AUTH_URL!.replace(/\/+$/, "")}/portal`;
    expect(m.to).toBe(FIRST);
    expect(m.subject).toBe(SUBJECT);
    expect(m.text).toContain("Smith & Sons Ltd");
    expect(m.html).toContain("Smith &amp; Sons Ltd");
    for (const body of [m.text, m.html]) {
      expect(body).toContain(url);
      expect(body).not.toMatch(/token/i);
      expect(body).toContain("enter this email address");
      expect(body).toContain("there is no password");
    }
    // Every link is the bare portal address.
    const links = [...m.html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(links).toEqual([url]);
    expect(m.text.match(/https?:\/\/\S+/g)).toEqual([url]);
  });

  it("is resent with manage_access only; a double click sends one email", async () => {
    const { clientId } = await portalClient();
    const ref = await refOf(clientId);
    const viewer = await employeeWith([
      ...FULL_CLIENT_GRANTS,
      ["portal.view", null],
    ]);
    expect(await errorCode(resendActivationEmail(viewer.actor, ref))).toBe(
      "FORBIDDEN",
    );
    const codes = await Promise.all([
      errorCode(resendActivationEmail(boss, ref)),
      errorCode(resendActivationEmail(boss, ref)),
    ]);
    expect(codes.sort()).toEqual(["CONFLICT", "OK"]);
    expect(outbox.messages).toHaveLength(2); // activation + one resend
    expect((await portalAudit(clientId)).map((e) => e.action)).toContain(
      "client.portal_email_resent",
    );
  });

  it("keeps the last successful time when a resend fails", async () => {
    const { clientId } = await portalClient();
    const before = (await tab(clientId)).access[0].activationEmailSentAt;
    outbox.failing = true;
    expect(await resendActivationEmail(boss, await refOf(clientId))).toEqual({
      emailSent: false,
    });
    expect((await tab(clientId)).access[0]).toMatchObject({
      activationEmailStatus: "failed",
      activationEmailSentAt: before,
    });
  });

  it("limits resends per access record", async () => {
    const { clientId } = await portalClient();
    for (let i = 0; i < MAX_RESENDS_PER_HOUR; i += 1)
      await resendActivationEmail(boss, await refOf(clientId));
    const ref = await refOf(clientId);
    expect(await errorCode(resendActivationEmail(boss, ref))).toBe(
      "RATE_LIMITED",
    );
    expect(outbox.messages).toHaveLength(1 + MAX_RESENDS_PER_HOUR);
    // The window ends: allowed again.
    await pool.query(
      `update portal_rate_limit set window_started_at = now() - interval '2 hours',
         expires_at = now() - interval '1 hour'`,
    );
    expect(await errorCode(resendActivationEmail(boss, ref))).toBe("OK");
  });

  it("only leaves an audit entry when the client was archived meanwhile", async () => {
    const { clientId } = await portalClient();
    const ref = await refOf(clientId);
    await archiveClient(boss, await clientRef(clientId));
    const before = await db.select().from(portalAccess);
    expect(
      await deliverActivationEmail({
        accessId: ref.accessId,
        clientId,
        clientName: "Synthetic",
        email: FIRST,
        actorUserId: boss.userId,
        context: {},
      }),
    ).toBe(true);
    expect(await db.select().from(portalAccess)).toEqual(before);
    expect((await portalAudit(clientId)).at(-1)?.action).toBe(
      "client.portal_email_sent",
    );
  });
});

describe("enabling and disabling", () => {
  it("grants the primary contact once and needs one with an email", async () => {
    const none = await makeClient(boss);
    expect(
      await errorCode(enablePortal(boss, await clientRef(none.clientId))),
    ).toBe("CONFLICT");
    const { clientId } = await makeClient(boss, {
      primaryContact: contact(FIRST),
    });
    const ref = await clientRef(clientId);
    expect(await enablePortal(boss, ref)).toMatchObject({ emailSent: true });
    expect(await errorCode(enablePortal(boss, ref))).toBe("CONFLICT");
    expect(outbox.messages).toHaveLength(1);
    expect(await statusOf(clientId)).toBe("active");
  });

  it("keeps every record and never brings closed access back", async () => {
    const { clientId } = await portalClient();
    await addPortalAccess(boss, { clientId, email: "second@client.test" });
    await removePortalAccess(boss, await refOf(clientId));
    await disablePortal(boss, await clientRef(clientId));
    expect((await tab(clientId)).enabled).toBe(false);
    expect(await statusOf(clientId, "second@client.test")).toBe("active");
    const sent = outbox.messages.length;
    expect(await enablePortal(boss, await clientRef(clientId))).toMatchObject({
      emailSent: null,
    });
    expect(await statusOf(clientId)).toBe("removed");
    expect(outbox.messages).toHaveLength(sent);
    expect(
      (await portalAudit(clientId)).map((e) => e.action).slice(-2),
    ).toEqual(["client.portal_disabled", "client.portal_enabled"]);
  });

  it("refuses actions that need an enabled portal while it is disabled", async () => {
    const { clientId } = await portalClient();
    await disablePortal(boss, await clientRef(clientId));
    expect(
      await errorCode(
        addPortalAccess(boss, { clientId, email: "new@client.test" }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(resendActivationEmail(boss, await refOf(clientId))),
    ).toBe("CONFLICT");
    await deactivatePortalAccess(boss, await refOf(clientId));
    expect(
      await errorCode(reactivatePortalAccess(boss, await refOf(clientId))),
    ).toBe("CONFLICT");
  });

  it("keeps working for an inactive client", async () => {
    const { clientId } = await portalClient();
    await deactivateClient(boss, await clientRef(clientId));
    expect((await tab(clientId)).enabled).toBe(true);
    expect(await statusOf(clientId)).toBe("active");
  });
});

describe("authorised emails", () => {
  it("adds emails, contacts or not, once each", async () => {
    const { clientId } = await portalClient();
    await addPortalAccess(boss, { clientId, email: " Second@Client.test " });
    expect(await statusOf(clientId, "second@client.test")).toBe("active");
    expect(
      await errorCode(
        addPortalAccess(boss, { clientId, email: "second@client.test" }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(addPortalAccess(boss, { clientId, email: "nope" })),
    ).toBe("VALIDATION");
    expect(outbox.messages).toHaveLength(2);
  });

  it("deactivates, reactivates, removes and grants again on one record", async () => {
    const { clientId } = await portalClient();
    const stale = await refOf(clientId);
    await deactivatePortalAccess(boss, stale);
    expect(await statusOf(clientId)).toBe("inactive");
    // A stale version, and a second deactivation.
    expect(await errorCode(removePortalAccess(boss, stale))).toBe("CONFLICT");
    expect(
      await errorCode(deactivatePortalAccess(boss, await refOf(clientId))),
    ).toBe("CONFLICT");
    await reactivatePortalAccess(boss, await refOf(clientId));
    expect(await statusOf(clientId)).toBe("active");
    await removePortalAccess(boss, await refOf(clientId));
    expect(
      await errorCode(reactivatePortalAccess(boss, await refOf(clientId))),
    ).toBe("CONFLICT");
    expect(await db.select().from(portalAccess)).toHaveLength(1);
    await addPortalAccess(boss, { clientId, email: FIRST });
    expect(await statusOf(clientId)).toBe("active");
    expect(await db.select().from(portalAccess)).toHaveLength(1);
    expect(await identities()).toHaveLength(1);
    expect(
      (await portalAudit(clientId))
        .map((e) => e.action)
        .filter((a) => a.includes("_access_")),
    ).toEqual([
      "client.portal_access_granted",
      "client.portal_access_deactivated",
      "client.portal_access_reactivated",
      "client.portal_access_removed",
      "client.portal_access_granted",
    ]);
  });

  it("ends access to one company only", async () => {
    const a = await portalClient();
    const b = await portalClient();
    const refA = await refOf(a.clientId);
    // A record of company A cannot be reached through company B.
    expect(
      await errorCode(
        removePortalAccess(boss, { ...refA, clientId: b.clientId }),
      ),
    ).toBe("NOT_FOUND");
    await removePortalAccess(boss, refA);
    expect(await statusOf(a.clientId)).toBe("removed");
    expect(await statusOf(b.clientId)).toBe("active");
  });

  it("never follows contact changes", async () => {
    const { clientId, primaryContactId } = await portalClient();
    await addContact(boss, {
      clientId,
      name: "Second Contact",
      email: "second@client.test",
    });
    expect((await tab(clientId)).access).toHaveLength(1);
    expect((await tab(clientId)).suggestions).toEqual([
      { name: "Second Contact", email: "second@client.test" },
    ]);
    const [c] = await db
      .select()
      .from(clientContact)
      .where(eq(clientContact.id, primaryContactId!));
    await updateContact(boss, {
      contactId: c.id,
      expectedVersion: c.version,
      email: "changed@client.test",
    });
    const { access } = await tab(clientId);
    expect(access.map((x) => x.email)).toEqual([FIRST]);
    expect(access[0]).toMatchObject({
      status: "active",
      contactName: null,
      contactPrimary: false,
    });
    expect(outbox.messages).toHaveLength(1);
  });

  it("is closed for an archived client and does not return with a restore", async () => {
    const { clientId } = await portalClient();
    await addPortalAccess(boss, { clientId, email: "second@client.test" });
    await archiveClient(boss, await clientRef(clientId));
    expect(await tab(clientId)).toMatchObject({
      enabled: false,
      archived: true,
    });
    const [archived] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "client.archived"));
    expect(archived).toMatchObject({
      before: { portalEnabled: true },
      after: { portalEnabled: false },
    });
    const current = await clientRef(clientId);
    const ref = await refOf(clientId);
    for (const call of [
      () => enablePortal(boss, current),
      () => addPortalAccess(boss, { clientId, email: "third@client.test" }),
      () => resendActivationEmail(boss, ref),
    ])
      expect(await errorCode(call())).toBe("CONFLICT");
    await deactivatePortalAccess(boss, await refOf(clientId));
    expect(
      await errorCode(reactivatePortalAccess(boss, await refOf(clientId))),
    ).toBe("CONFLICT");
    await removePortalAccess(boss, await refOf(clientId, "second@client.test"));
    await restoreClient(boss, await clientRef(clientId));
    expect((await tab(clientId)).enabled).toBe(false);
    expect(await statusOf(clientId)).toBe("inactive");
  });
});

describe("permission, scope and privacy", () => {
  it("needs portal.manage_access, the client's scope and contact details", async () => {
    const { clientId } = await portalClient();
    const add = { clientId, email: "new@client.test" };
    const portal: Grants = [
      ["portal.view", null],
      ["portal.manage_access", null],
    ];
    const viewer = await employeeWith([
      ["clients.view", "all"],
      ["clients.update", null],
      ["clients.manage_contacts", null],
      ["clients.fields.contact_details.edit", null],
      ["portal.view", null],
    ]);
    const own = await employeeWith([
      ["clients.view", "own"],
      ["clients.fields.contact_details.edit", null],
      ...portal,
    ]);
    const blind = await employeeWith([["clients.view", "all"], ...portal]);
    const ref = await refOf(clientId);
    const c = await clientRef(clientId);
    for (const [actor, code] of [
      [viewer.actor, "FORBIDDEN"],
      [own.actor, "NOT_FOUND"],
      [blind.actor, "FORBIDDEN"],
    ] as const) {
      for (const call of [
        () => addPortalAccess(actor, add),
        () => deactivatePortalAccess(actor, ref),
        () => removePortalAccess(actor, ref),
        () => resendActivationEmail(actor, ref),
        () => disablePortal(actor, c),
      ])
        expect(await errorCode(call())).toBe(code);
    }
    expect((await tab(clientId)).access).toHaveLength(1);
    expect(await errorCode(tab(clientId, own.actor))).toBe("NOT_FOUND");
  });

  it("hides emails from viewers without contact details, also in the activity", async () => {
    const { clientId } = await portalClient();
    const blind = await employeeWith([
      ["clients.view", "all"],
      ["clients.view_activity", "all"],
      ["portal.view", null],
    ]);
    const seen = await tab(clientId, blind.actor);
    expect(seen.allowed.manage).toBe(false);
    expect(seen.suggestions).toEqual([]);
    expect(seen.access).toHaveLength(1);
    const activity = await listClientActivity(blind.actor, {
      clientId,
      portalOnly: true,
    });
    expect(activity.rows).toHaveLength(3);
    expect(
      activity.rows.every((r) => r.action.startsWith("client.portal")),
    ).toBe(true);
    expect(JSON.stringify([seen, activity])).not.toContain(FIRST);
  });

  it("needs portal.view for the tab", async () => {
    const { clientId } = await portalClient();
    const plain = await employeeWith(FULL_CLIENT_GRANTS);
    expect(await errorCode(tab(clientId, plain.actor))).toBe("FORBIDDEN");
  });

  it("leaves ordinary client edits alone", async () => {
    const { clientId } = await portalClient();
    await updateClient(boss, {
      ...(await clientRef(clientId)),
      industry: "Synthetic",
      portalEnabled: false,
    });
    expect(await clientRow(clientId)).toMatchObject({
      industry: "Synthetic",
      portalEnabled: true,
    });
  });
});
