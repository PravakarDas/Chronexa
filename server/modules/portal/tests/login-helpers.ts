// Shared setup for the portal sign-in tests. Synthetic data only.
import { createHash, randomBytes } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { client } from "@/server/modules/clients/schema";
import {
  FULL_CLIENT_GRANTS,
  employeeWith,
  makeClient,
} from "@/server/modules/clients/tests/helpers";
import { getClientPortal } from "@/server/modules/portal/access-service";
import {
  consumeLoginToken,
  requestLoginLink,
} from "@/server/modules/portal/login-service";
import {
  portalIdentity,
  portalLoginToken,
  portalSession,
} from "@/server/modules/portal/schema";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { type Outbox, tokenFrom } from "@/test/mail";

export const EMAIL = "client-user@client.test";
export const LOGIN_SUBJECT = "Your Chronexa Client Portal login link";
export const CONTEXT = { via: "portal", ip: "203.0.113.9" };
export const PORTAL_MANAGER: ReadonlyArray<readonly [string, Scope | null]> = [
  ...FULL_CLIENT_GRANTS,
  ["portal.view", null],
  ["portal.manage_access", null],
  ["portal.revoke_sessions", null],
];

export const sha256 = (v: string) =>
  createHash("sha256").update(v, "utf8").digest("hex");

/** A fresh database with the portal on and someone who may manage it. */
export async function setupPortal() {
  await resetDatabase();
  const ctx = await setupAccess();
  await setPortalModule(ctx.superAdmin, true);
  const boss = (await employeeWith(PORTAL_MANAGER, "Portal Manager")).actor;
  return { ctx, boss };
}

export const setPortalModule = (actor: Actor, enabled: boolean) =>
  setModuleEnabled(actor, { moduleKey: "portal", enabled });

/** A client whose portal is on for `email`. */
export async function portalClient(
  boss: Actor,
  email = EMAIL,
  over: Record<string, unknown> = {},
) {
  return makeClient(boss, {
    primaryContact: {
      name: "Synthetic Contact",
      email,
      phone: null,
      jobTitle: null,
    },
    enablePortal: true,
    ...over,
  });
}

export async function clientRef(clientId: string) {
  const [c] = await db.select().from(client).where(eq(client.id, clientId));
  return { clientId, expectedVersion: c.version };
}

export async function accessRef(boss: Actor, clientId: string, email = EMAIL) {
  const a = (await getClientPortal(boss, clientId)).access.find(
    (x) => x.email === email,
  );
  if (!a) throw new Error("no such access");
  return { clientId, accessId: a.id, expectedVersion: a.version };
}

export const loginMails = (outbox: Outbox) =>
  outbox.messages.filter((m) => m.subject === LOGIN_SUBJECT);

/** Requests a link and returns the raw token from the email. */
export async function linkToken(outbox: Outbox, email = EMAIL) {
  const before = loginMails(outbox).length;
  await requestLoginLink(email, CONTEXT);
  const mails = loginMails(outbox);
  if (mails.length !== before + 1) throw new Error("no login email was sent");
  return tokenFrom(mails[mails.length - 1]);
}

/** Signs in through a link and returns the raw session token. */
export async function signInToPortal(outbox: Outbox, email = EMAIL) {
  const login = await consumeLoginToken(
    await linkToken(outbox, email),
    CONTEXT,
  );
  if (!login) throw new Error("the login was refused");
  return login.sessionToken;
}

/** For tests that sign in more often than the limits allow. */
export const clearLimits = () => db.execute(sql`delete from portal_rate_limit`);

export async function identityId(email = EMAIL) {
  const [i] = await db
    .select({ id: portalIdentity.id })
    .from(portalIdentity)
    .where(eq(portalIdentity.email, email));
  return i.id;
}

/** A token or session that ended `minutesAgo`; the database never lets one be changed. */
export async function insertExpired(
  table: typeof portalLoginToken | typeof portalSession,
  identity: string,
  minutesAgo = 1,
) {
  const raw = randomBytes(32).toString("base64url");
  // Both tables have these columns; the cast only picks one insert type.
  await db.insert(table as typeof portalSession).values({
    identityId: identity,
    tokenHash: sha256(raw),
    createdAt: sql`now() - make_interval(mins => ${minutesAgo + 60})`,
    expiresAt: sql`now() - make_interval(mins => ${minutesAgo})`,
  });
  return raw;
}

export const allTokens = () =>
  db.select().from(portalLoginToken).orderBy(asc(portalLoginToken.createdAt));
export const allSessions = () =>
  db.select().from(portalSession).orderBy(asc(portalSession.createdAt));
export const auditOf = (action: string) =>
  db.select().from(auditLog).where(eq(auditLog.action, action));
