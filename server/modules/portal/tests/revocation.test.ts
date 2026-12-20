// Phase 13.3: every way of ending portal access also ends the sign-ins, for
// good, and nothing else. Synthetic data; mail goes to an in-memory outbox.
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import {
  activateClient,
  archiveClient,
  deactivateClient,
  restoreClient,
} from "@/server/modules/clients/client-service";
import {
  FULL_CLIENT_GRANTS,
  employeeWith,
} from "@/server/modules/clients/tests/helpers";
import {
  deactivatePortalAccess,
  disablePortal,
  enablePortal,
  getClientPortal,
  reactivatePortalAccess,
  removePortalAccess,
  revokePortalSessions,
} from "@/server/modules/portal/access-service";
import { consumeLoginToken } from "@/server/modules/portal/login-service";
import { portalAccess } from "@/server/modules/portal/schema";
import { readPortalSession } from "@/server/modules/portal/session-service";
import { errorCode } from "@/test/actors";
import {
  backendBlockedBy,
  openConnection,
  releaseConnections,
} from "@/test/locks";
import { installOutbox } from "@/test/mail";
import {
  CONTEXT,
  EMAIL,
  accessRef,
  allSessions,
  allTokens,
  auditOf,
  clearLimits,
  clientRef,
  linkToken,
  portalClient,
  setPortalModule,
  setupPortal,
  signInToPortal,
} from "./login-helpers";

const OTHER = "other-user@client.test";
const outbox = installOutbox();
let boss: Actor;
let superAdmin: Actor;

beforeEach(async () => {
  const s = await setupPortal();
  boss = s.boss;
  superAdmin = s.ctx.superAdmin;
});
afterEach(releaseConnections);

/** Two sessions and an unused link. */
async function signedIn(email = EMAIL) {
  const sessions = [
    await signInToPortal(outbox, email),
    await signInToPortal(outbox, email),
  ];
  const link = await linkToken(outbox, email);
  await clearLimits();
  return { sessions, link };
}
type SignIn = Awaited<ReturnType<typeof signedIn>>;

async function expectEnded(s: SignIn) {
  for (const raw of s.sessions) expect(await readPortalSession(raw)).toBeNull();
  expect(await consumeLoginToken(s.link, CONTEXT)).toBeNull();
}
/** Closed in the database itself, not only refused by the request checks. */
async function expectClosedRows() {
  expect((await allSessions()).filter((x) => !x.revokedAt)).toEqual([]);
  expect(
    (await allTokens()).filter((x) => !x.revokedAt && !x.consumedAt),
  ).toEqual([]);
}

const ENDINGS: [string, string, (clientId: string) => Promise<unknown>][] = [
  [
    "disabling the client portal",
    "Client portal disabled",
    async (id) => disablePortal(boss, await clientRef(id)),
  ],
  [
    "archiving the client",
    "Client archived",
    async (id) => archiveClient(boss, await clientRef(id)),
  ],
  [
    "deactivating access",
    "Access deactivated",
    async (id) => deactivatePortalAccess(boss, await accessRef(boss, id)),
  ],
  [
    "removing access",
    "Access removed",
    async (id) => removePortalAccess(boss, await accessRef(boss, id)),
  ],
  [
    "a staff sign-out",
    "Signed out by staff",
    async (id) => revokePortalSessions(boss, await accessRef(boss, id)),
  ],
];

describe("ending access", () => {
  it.each(ENDINGS)("%s ends sessions and links", async (_n, reason, end) => {
    const { clientId } = await portalClient(boss);
    await portalClient(boss, OTHER);
    const mine = await signedIn();
    const bystander = await signedIn(OTHER);
    await end(clientId);
    await expectEnded(mine);
    const [entry, ...more] = await auditOf("client.portal_sessions_revoked");
    expect(more).toEqual([]);
    expect(entry).toMatchObject({
      actorUserId: boss.userId,
      entityType: "client",
      entityId: clientId,
      after: { reason, sessionsRevoked: 2, linksRevoked: 1 },
    });
    // Nobody else is signed out.
    for (const raw of bystander.sessions)
      expect(await readPortalSession(raw)).not.toBeNull();
    expect(await consumeLoginToken(bystander.link, CONTEXT)).not.toBeNull();
  });

  it.each(ENDINGS)(
    "%s keeps access to another company",
    async (_n, _r, end) => {
      const { clientId } = await portalClient(boss);
      const other = await portalClient(boss);
      const before = await signedIn();
      await end(clientId);
      await expectEnded(before);
      await expectClosedRows();
      const [kept] = await db
        .select()
        .from(portalAccess)
        .where(eq(portalAccess.clientId, other.clientId));
      expect(kept.status).toBe("active");
      const again = await signInToPortal(outbox);
      expect(
        (await readPortalSession(again))!.companies.map((c) => c.id),
      ).toContain(other.clientId);
    },
  );

  it("giving access back revives nothing", async () => {
    const { clientId } = await portalClient(boss);
    const first = await signedIn();
    await disablePortal(boss, await clientRef(clientId));
    await enablePortal(boss, await clientRef(clientId));
    await expectEnded(first);

    const second = await signedIn();
    await deactivatePortalAccess(boss, await accessRef(boss, clientId));
    await reactivatePortalAccess(boss, await accessRef(boss, clientId));
    await expectEnded(second);

    const third = await signedIn();
    await archiveClient(boss, await clientRef(clientId));
    await restoreClient(boss, await clientRef(clientId));
    await enablePortal(boss, await clientRef(clientId));
    await expectEnded(third);
    // A new login works.
    expect(
      await readPortalSession(await signInToPortal(outbox)),
    ).not.toBeNull();
  });

  it("deactivating or activating the client signs nobody out", async () => {
    const { clientId } = await portalClient(boss);
    const s = await signedIn();
    await deactivateClient(boss, await clientRef(clientId));
    await activateClient(boss, await clientRef(clientId));
    for (const raw of s.sessions)
      expect(await readPortalSession(raw)).not.toBeNull();
  });

  it("archiving with the portal already off leaves later sign-ins alone", async () => {
    const { clientId } = await portalClient(boss);
    await portalClient(boss);
    await disablePortal(boss, await clientRef(clientId));
    const raw = await signInToPortal(outbox);
    await archiveClient(boss, await clientRef(clientId));
    expect(await readPortalSession(raw)).not.toBeNull();
  });

  it("is audited only when something was revoked", async () => {
    const { clientId } = await portalClient(boss);
    await disablePortal(boss, await clientRef(clientId));
    expect(await auditOf("client.portal_sessions_revoked")).toEqual([]);
  });
});

describe("module switch", () => {
  it.each(["portal", "projects"])(
    "switching %s off signs everyone out and keeps access",
    async (moduleKey) => {
      await portalClient(boss);
      await portalClient(boss, OTHER);
      const a = await signedIn();
      const b = await signedIn(OTHER);
      await setModuleEnabled(superAdmin, { moduleKey, enabled: false });
      await expectClosedRows();
      const [entry] = await db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.action, "module.disabled"),
            eq(auditLog.entityId, moduleKey),
          ),
        );
      expect(entry.after).toMatchObject({
        sessionsRevoked: 4,
        linksRevoked: 2,
      });
      await setModuleEnabled(superAdmin, { moduleKey, enabled: true });
      await expectEnded(a);
      await expectEnded(b);
      const access = await db.select().from(portalAccess);
      expect(access.map((x) => x.status)).toEqual(["active", "active"]);
      expect(
        await readPortalSession(await signInToPortal(outbox)),
      ).not.toBeNull();
    },
  );

  it("switching an unrelated module off signs nobody out", async () => {
    await portalClient(boss);
    const raw = await signInToPortal(outbox);
    await setModuleEnabled(superAdmin, {
      moduleKey: "timesheets",
      enabled: false,
    });
    expect(await readPortalSession(raw)).not.toBeNull();
  });
});

describe("signing out by staff", () => {
  it("needs portal.revoke_sessions, the client's scope and contact details", async () => {
    const { clientId } = await portalClient(boss);
    const raw = await signInToPortal(outbox);
    const ref = await accessRef(boss, clientId);
    const manager = await employeeWith([
      ...FULL_CLIENT_GRANTS,
      ["portal.view", null],
      ["portal.manage_access", null],
    ]);
    const own = await employeeWith([
      ["clients.view", "own"],
      ["clients.fields.contact_details.edit", null],
      ["portal.view", null],
      ["portal.revoke_sessions", null],
    ]);
    const blind = await employeeWith([
      ["clients.view", "all"],
      ["portal.view", null],
      ["portal.revoke_sessions", null],
    ]);
    for (const [actor, code] of [
      [manager.actor, "FORBIDDEN"],
      [own.actor, "NOT_FOUND"],
      [blind.actor, "FORBIDDEN"],
    ] as const)
      expect(await errorCode(revokePortalSessions(actor, ref))).toBe(code);
    expect(await readPortalSession(raw)).not.toBeNull();
    expect((await getClientPortal(manager.actor, clientId)).allowed).toEqual({
      manage: true,
      revokeSessions: false,
    });
    expect(
      (await getClientPortal(blind.actor, clientId)).allowed.revokeSessions,
    ).toBe(false);
  });

  it("works without permission to manage access", async () => {
    const { clientId } = await portalClient(boss);
    const raw = await signInToPortal(outbox);
    const { actor } = await employeeWith([
      ["clients.view", "all"],
      ["clients.fields.contact_details.read", null],
      ["portal.view", null],
      ["portal.revoke_sessions", null],
    ]);
    const ref = await accessRef(boss, clientId);
    expect(await revokePortalSessions(actor, ref)).toEqual({ revoked: true });
    expect(await revokePortalSessions(actor, ref)).toEqual({ revoked: false });
    expect(await readPortalSession(raw)).toBeNull();
    expect(
      await errorCode(disablePortal(actor, await clientRef(clientId))),
    ).toBe("FORBIDDEN");
  });

  it("reaches a person only through active access to that client", async () => {
    const a = await portalClient(boss);
    const b = await portalClient(boss, OTHER);
    const ref = await accessRef(boss, b.clientId, OTHER);
    expect(
      await errorCode(
        revokePortalSessions(boss, { ...ref, clientId: a.clientId }),
      ),
    ).toBe("NOT_FOUND");
    await removePortalAccess(boss, ref);
    expect(
      await errorCode(
        revokePortalSessions(boss, await accessRef(boss, b.clientId, OTHER)),
      ),
    ).toBe("CONFLICT");
  });
});

describe("a login racing a revocation", () => {
  it.each(ENDINGS.filter(([n]) => n !== "a staff sign-out"))(
    "%s while a login commits leaves no session",
    async (_n, _r, end) => {
      const { clientId } = await portalClient(boss);
      const link = await linkToken(outbox);
      await Promise.all([consumeLoginToken(link, CONTEXT), end(clientId)]);
      await expectClosedRows();
    },
  );

  it("switching the module off waits for the login, then ends it", async () => {
    await portalClient(boss);
    const link = await linkToken(outbox);
    const { client: holder, pid } = await openConnection();
    await holder.query("begin");
    // Holds the login at its last lock, after it has the module settings.
    await holder.query("select 1 from portal_identity for update");
    const login = consumeLoginToken(link, CONTEXT);
    const loginPid = await backendBlockedBy(pid);
    const off = setPortalModule(superAdmin, false);
    await backendBlockedBy(loginPid);
    await holder.query("commit");
    expect(await login).not.toBeNull();
    await off;
    await expectClosedRows();
  });
});
