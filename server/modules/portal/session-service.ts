// Portal sessions: who is signed in to the client portal, and to which
// companies. Independent of Better Auth: nothing here reads a staff user,
// session, role or permission.
//
// A session lasts 60 minutes from sign-in and is never extended. Everything
// it depends on is read from the database on every request: the session, the
// module switch and the companies. Never cache any of it between requests.
import "server-only";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import type { AuditContext } from "@/server/core/audit/schema";
import { writeAudit } from "@/server/core/audit/write";
import { appRegistry } from "@/server/core/registry";
import { resolveEnabledModules } from "@/server/core/registry/registry";
import { moduleSetting } from "../access/schema";
import { client } from "../clients/schema";
// 256 random bits, stored only as a SHA-256 hash: the project's one token format.
import { hashInvitationToken as hashToken } from "../employees/tokens";
import { PORTAL_PATH } from "./grant-service";
import { portalAccess, portalIdentity, portalSession } from "./schema";

/** Lifetime of a login link and of a session. The database enforces it too. */
export const PORTAL_TTL_MINUTES = 60;

/** Login and session tokens: 32 bytes as base64url. */
export const PORTAL_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** The only company fields that ever reach a client's browser. */
export interface PortalCompany {
  id: string;
  name: string;
}

export interface PortalSessionView {
  email: string;
  secondsLeft: number;
  /** Never empty: without a usable company there is no session. */
  companies: PortalCompany[];
}

/** Modules that are on, with every module they depend on. */
export async function enabledModules(
  executor: DbExecutor,
): Promise<Set<string>> {
  const rows = await executor
    .select({ key: moduleSetting.moduleKey, enabled: moduleSetting.enabled })
    .from(moduleSetting);
  return resolveEnabledModules(
    appRegistry,
    new Map(rows.map((r) => [r.key, r.enabled])),
  );
}

export const portalModuleEnabled = async (executor: DbExecutor) =>
  (await enabledModules(executor)).has("portal");

/**
 * The companies an identity may open now: active access, portal on, not
 * archived. An inactive client keeps its portal (docs/BUSINESS_RULES.md).
 */
export async function eligibleCompanies(
  executor: DbExecutor,
  identityId: string,
): Promise<PortalCompany[]> {
  return executor
    .select({ id: client.id, name: client.name })
    .from(portalAccess)
    .innerJoin(client, eq(client.id, portalAccess.clientId))
    .where(
      and(
        eq(portalAccess.identityId, identityId),
        eq(portalAccess.status, "active"),
        eq(client.portalEnabled, true),
        isNull(client.archivedAt),
      ),
    )
    .orderBy(asc(client.name), asc(client.id));
}

/** Where a signed-in person starts: their company, or the choice of one. */
export function portalHome(companies: PortalCompany[]): string {
  return companies.length === 1
    ? `${PORTAL_PATH}/${companies[0].id}`
    : `${PORTAL_PATH}/companies`;
}

/** The session behind a raw cookie value, or null for any reason at all. */
export async function readPortalSession(
  token: string | undefined,
  executor: DbExecutor = db,
): Promise<PortalSessionView | null> {
  if (!token || !PORTAL_TOKEN_RE.test(token)) return null;
  const [row] = await executor
    .select({
      identityId: portalSession.identityId,
      email: portalIdentity.email,
      secondsLeft: sql<number>`ceil(extract(epoch from ${portalSession.expiresAt} - now()))::int`,
    })
    .from(portalSession)
    .innerJoin(portalIdentity, eq(portalIdentity.id, portalSession.identityId))
    .where(
      and(
        eq(portalSession.tokenHash, hashToken(token)),
        isNull(portalSession.revokedAt),
        gt(portalSession.expiresAt, sql`now()`),
      ),
    );
  if (!row || !(await portalModuleEnabled(executor))) return null;
  const companies = await eligibleCompanies(executor, row.identityId);
  if (companies.length === 0) return null;
  return { email: row.email, secondsLeft: row.secondsLeft, companies };
}

/** Signs one browser out. Safe to repeat; other sessions stay. */
export async function endPortalSession(
  token: string | undefined,
  context: AuditContext,
): Promise<void> {
  if (!token || !PORTAL_TOKEN_RE.test(token)) return;
  await db.transaction(async (tx) => {
    const [ended] = await tx
      .update(portalSession)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(portalSession.tokenHash, hashToken(token)),
          isNull(portalSession.revokedAt),
          gt(portalSession.expiresAt, sql`now()`),
        ),
      )
      .returning({ identityId: portalSession.identityId });
    if (!ended) return;
    await writeAudit(tx, {
      actorUserId: null,
      actorType: "portal",
      action: "portal.logout",
      entityType: "portal_identity",
      entityId: ended.identityId,
      context,
    });
  });
}
