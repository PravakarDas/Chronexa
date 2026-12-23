// Ends portal sign-ins: live sessions and unused login links.
//
// A session belongs to an identity, not to one company, so ending access to
// one company signs the person out everywhere. Their access to other
// companies is untouched: they can request a new link at once.
//
// Callers hold the locks before portal_identity in the lock order
// (server/modules/portal/schema.ts). Every login also locks the identity, so
// a login in progress either commits first and is revoked here, or waits and
// then finds its access gone.
import "server-only";
import { type SQL, and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { auditContext } from "@/server/core/service-utils";
import {
  portalAccess,
  portalIdentity,
  portalLoginToken,
  portalSession,
} from "./schema";

export interface Revoked {
  sessionsRevoked: number;
  linksRevoked: number;
}

/** Open tokens include expired unused ones (see portal_login_token_open_uq). */
export async function revokeOpenLinks(
  tx: DbExecutor,
  where?: SQL,
): Promise<number> {
  const rows = await tx
    .update(portalLoginToken)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        isNull(portalLoginToken.consumedAt),
        isNull(portalLoginToken.revokedAt),
        where,
      ),
    )
    .returning({ id: portalLoginToken.id });
  return rows.length;
}

async function revokeSessions(tx: DbExecutor, where?: SQL): Promise<number> {
  const rows = await tx
    .update(portalSession)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        isNull(portalSession.revokedAt),
        gt(portalSession.expiresAt, sql`now()`),
        where,
      ),
    )
    .returning({ id: portalSession.id });
  return rows.length;
}

/** Signs the given identities out everywhere. */
export async function revokeIdentities(
  tx: DbExecutor,
  identityIds: string[],
): Promise<Revoked> {
  if (identityIds.length === 0) return { sessionsRevoked: 0, linksRevoked: 0 };
  await tx
    .select({ id: portalIdentity.id })
    .from(portalIdentity)
    .where(inArray(portalIdentity.id, identityIds))
    .orderBy(portalIdentity.id)
    .for("update");
  return {
    sessionsRevoked: await revokeSessions(
      tx,
      inArray(portalSession.identityId, identityIds),
    ),
    linksRevoked: await revokeOpenLinks(
      tx,
      inArray(portalLoginToken.identityId, identityIds),
    ),
  };
}

/**
 * Signs everyone with active access to a client out. The caller holds the
 * client row FOR UPDATE, so its access records cannot change meanwhile.
 */
export async function revokeClientPortal(
  tx: DbExecutor,
  me: Actor,
  clientId: string,
  reason: string,
): Promise<void> {
  const rows = await tx
    .select({ id: portalAccess.identityId })
    .from(portalAccess)
    .where(
      and(
        eq(portalAccess.clientId, clientId),
        eq(portalAccess.status, "active"),
      ),
    );
  const revoked = await revokeIdentities(
    tx,
    rows.map((r) => r.id),
  );
  await auditRevocation(tx, me, clientId, reason, revoked);
}

/**
 * Signs every portal user out (the module was switched off). The caller
 * holds every module_setting row FOR UPDATE, which each login needs first.
 */
export async function revokeEveryone(tx: DbExecutor): Promise<Revoked> {
  return {
    sessionsRevoked: await revokeSessions(tx),
    linksRevoked: await revokeOpenLinks(tx),
  };
}

/** Records a revocation on the client's activity. Nothing revoked: no entry. */
export async function auditRevocation(
  tx: DbExecutor,
  me: Actor,
  clientId: string,
  reason: string,
  revoked: Revoked,
  access?: { id: string; email: string },
): Promise<void> {
  if (revoked.sessionsRevoked + revoked.linksRevoked === 0) return;
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: "client.portal_sessions_revoked",
    entityType: "client",
    entityId: clientId,
    after: {
      reason,
      ...(access ? { accessId: access.id, email: access.email } : {}),
      ...revoked,
    },
    context: auditContext(me),
  });
}
