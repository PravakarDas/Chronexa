// Granting portal access to one email and telling that person about it.
// Used by the client create form (Clients) and by access-service.ts; callers
// have authorised portal.manage_access and locked the client first.
//
// The activation email is an announcement: it holds the portal address and no
// token or password. It is sent only after the granting transaction has
// committed, so a mail failure never undoes a grant.
import "server-only";
import { and, eq, isNull, ne } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import type { AuditContext } from "@/server/core/audit/schema";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { conflict } from "@/server/core/authz/errors";
import { type SendResult, sendMail } from "@/server/core/mail/send";
import {
  appBaseUrl,
  portalActivationEmail,
} from "@/server/core/mail/templates";
import { auditContext } from "@/server/core/service-utils";
import { client } from "../clients/schema";
import { portalAccess, portalIdentity } from "./schema";

export const PORTAL_PATH = "/portal";

/** The portal address, from trusted configuration (never request headers). */
export function portalUrl(): string {
  return `${appBaseUrl()}${PORTAL_PATH}`;
}

/** What delivery needs after the granting transaction has committed. */
export interface PendingActivation {
  accessId: string;
  clientId: string;
  clientName: string;
  email: string;
  actorUserId: string;
  context: AuditContext;
}

/** The access record of one email for one client, locked FOR UPDATE. */
export async function lockAccessByEmail(
  tx: DbExecutor,
  clientId: string,
  email: string,
) {
  const [row] = await tx
    .select({
      id: portalAccess.id,
      status: portalAccess.status,
      version: portalAccess.version,
    })
    .from(portalAccess)
    .innerJoin(portalIdentity, eq(portalIdentity.id, portalAccess.identityId))
    .where(
      and(eq(portalAccess.clientId, clientId), eq(portalIdentity.email, email)),
    )
    .for("update", { of: portalAccess });
  return row;
}

/**
 * Grants a (normalised) email access to one client. The identity is reused
 * when the email already has one; removed access is granted again on the same
 * record. Active and deactivated access is refused with a clear message.
 */
export async function grantPortalAccess(
  tx: DbExecutor,
  me: Actor,
  input: {
    clientId: string;
    clientName: string;
    email: string;
    contactId: string | null;
  },
): Promise<PendingActivation> {
  const { clientId, clientName, email, contactId } = input;
  const existing = await lockAccessByEmail(tx, clientId, email);
  if (existing && existing.status !== "removed") {
    throw conflict(
      existing.status === "active"
        ? "This email address already has portal access for this client."
        : "This email address is deactivated for this client. Reactivate it instead.",
      { field: "email" },
    );
  }

  const granted = {
    clientContactId: contactId,
    status: "active" as const,
    grantedBy: me.userId,
    grantedAt: new Date(),
    activationEmailStatus: "pending" as const,
    deactivatedAt: null,
    removedAt: null,
    updatedAt: new Date(),
  };
  let accessId: string;
  if (existing) {
    accessId = existing.id;
    await tx
      .update(portalAccess)
      .set({ ...granted, version: existing.version + 1 })
      .where(eq(portalAccess.id, existing.id));
  } else {
    // A concurrent grant of the same email elsewhere waits here, then reuses
    // the identity the other transaction committed.
    await tx
      .insert(portalIdentity)
      .values({ email })
      .onConflictDoNothing({ target: portalIdentity.email });
    const [identity] = await tx
      .select({ id: portalIdentity.id })
      .from(portalIdentity)
      .where(eq(portalIdentity.email, email));
    const [row] = await tx
      .insert(portalAccess)
      .values({ ...granted, identityId: identity.id, clientId })
      .returning({ id: portalAccess.id });
    accessId = row.id;
  }

  const context = auditContext(me);
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: "client.portal_access_granted",
    entityType: "client",
    entityId: clientId,
    before: existing ? { accessStatus: "removed" } : null,
    after: {
      accessId,
      email,
      ...(contactId ? { contactId } : {}),
      accessStatus: "active",
    },
    context,
  });
  return {
    accessId,
    clientId,
    clientName,
    email,
    actorUserId: me.userId,
    context,
  };
}

/**
 * Sends the activation email and records the outcome. Never throws: the
 * grant is already committed, so a caller must not report it as failed.
 * The outcome does not change the access version (it is not an access
 * change, so it must not make another employee's screen stale).
 */
export async function deliverActivationEmail(
  p: PendingActivation,
): Promise<boolean> {
  let result: SendResult;
  try {
    result = await sendMail(
      portalActivationEmail({
        to: p.email,
        clientName: p.clientName,
        portalUrl: portalUrl(),
      }),
    );
  } catch {
    result = { ok: false, reason: "invalid_config" };
  }
  const status = result.ok ? "sent" : "failed";
  try {
    await db.transaction(async (tx) => {
      // Archived or removed meanwhile: the record is closed, keep only the
      // audit entry.
      const [open] = await tx
        .select({ id: client.id })
        .from(client)
        .where(and(eq(client.id, p.clientId), isNull(client.archivedAt)))
        .for("share");
      if (open) {
        await tx
          .update(portalAccess)
          .set({
            activationEmailStatus: status,
            ...(result.ok ? { activationEmailSentAt: new Date() } : {}),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(portalAccess.id, p.accessId),
              ne(portalAccess.status, "removed"),
            ),
          );
      }
      await writeAudit(tx, {
        actorUserId: p.actorUserId,
        actorType: "employee",
        action: result.ok
          ? "client.portal_email_sent"
          : "client.portal_email_failed",
        entityType: "client",
        entityId: p.clientId,
        before: { emailStatus: "pending" },
        after: {
          accessId: p.accessId,
          email: p.email,
          emailStatus: status,
          ...(result.ok ? {} : { reason: result.reason }),
        },
        context: p.context,
      });
    });
  } catch {
    console.error("[portal] Could not record the activation email outcome");
  }
  return result.ok;
}
