// Staff-side management of a client's portal (Phase 13.2): enable, disable,
// add, deactivate, reactivate, remove, resend the activation email, and the
// Portal tab.
//
// Rules (docs/BUSINESS_RULES.md "Client portal"):
// - every change needs portal.manage_access, a client the actor may manage
//   (lockClientForChange) and Read access to contact details: a caller who
//   cannot see email addresses must not test them here;
// - the portal module must be on (authorize and lockActor check it);
// - access belongs to an email, not to a contact: contact changes never
//   grant, move or end it;
// - each record covers one client only: nothing here touches another client's
//   access of the same identity;
// - while a client is archived, access can only be deactivated or removed.
//
// NOT IMPLEMENTED HERE (Phase 13.3): there is no portal login yet, so no
// login token or session exists to revoke. `disablePortal`, `changeAccess`
// (deactivate, remove), archiving a client (clients/client-service.ts) and
// switching the module off (access/module-service.ts) must then revoke them
// in the same transaction. See docs/plans/client-portal.md.
//
// Lock order: actor and module settings → client → access → identity.
import "server-only";
import { and, asc, eq, notExists, sql } from "drizzle-orm";
import { type Transaction, db } from "@/db";
import { user } from "@/db/schema";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import {
  conflict,
  forbidden,
  notFound,
  rateLimited,
} from "@/server/core/authz/errors";
import { canField, maskFields } from "@/server/core/authz/fields";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import {
  lockClientForChange,
  rethrowClientError,
} from "../clients/client-service";
import { mayManageClient } from "../clients/public-api";
import {
  contactWithEmail,
  findClientInScope,
  primaryContactOf,
} from "../clients/repository";
import { client, clientContact } from "../clients/schema";
import {
  type PendingActivation,
  deliverActivationEmail,
  grantPortalAccess,
  lockAccessByEmail,
  portalUrl,
} from "./grant-service";
import { consumePortalRateLimit } from "./rate-limit";
import {
  type PortalAccessStatus,
  type PortalEmailStatus,
  portalAccess,
  portalIdentity,
} from "./schema";
import {
  addPortalAccessSchema,
  portalAccessRefSchema,
  portalClientIdSchema,
  portalClientSchema,
} from "./validation";

const MANAGE = "portal.manage_access";
export const MAX_RESENDS_PER_HOUR = 5;

export const PORTAL_DISABLED_MESSAGE =
  "The client portal is disabled for this client. Enable it first.";
const STALE_ACCESS_MESSAGE =
  "This portal access was changed by someone else. Reload and try again.";

function seesEmails(actor: Actor, registry: Registry): boolean {
  return canField(actor, "clients", "contact_details", "read", registry);
}

async function lockManagedClient(
  tx: Transaction,
  actor: Actor,
  clientId: string,
  registry: Registry,
  opts: { expectedVersion?: number; allowArchived?: boolean } = {},
) {
  const { me, target } = await lockClientForChange(
    tx,
    actor,
    MANAGE,
    clientId,
    registry,
    opts,
  );
  if (!seesEmails(me, registry)) {
    throw forbidden("Managing portal access needs access to contact details.");
  }
  return { me, target };
}

/** The access record of this client, locked, after the version check. */
async function lockAccess(
  tx: Transaction,
  ref: { clientId: string; accessId: string; expectedVersion: number },
) {
  const [row] = await tx
    .select({
      id: portalAccess.id,
      status: portalAccess.status,
      version: portalAccess.version,
      emailStatus: portalAccess.activationEmailStatus,
      email: portalIdentity.email,
    })
    .from(portalAccess)
    .innerJoin(portalIdentity, eq(portalIdentity.id, portalAccess.identityId))
    .where(
      and(
        eq(portalAccess.id, ref.accessId),
        eq(portalAccess.clientId, ref.clientId),
      ),
    )
    .for("update", { of: portalAccess });
  if (!row) throw notFound("Portal access not found.");
  if (row.version !== ref.expectedVersion) throw conflict(STALE_ACCESS_MESSAGE);
  return row;
}

async function setPortalEnabled(
  tx: Transaction,
  me: Actor,
  target: { id: string; version: number },
  enabled: boolean,
): Promise<number> {
  const version = target.version + 1;
  await tx
    .update(client)
    .set({
      portalEnabled: enabled,
      version,
      updatedBy: me.userId,
      updatedAt: new Date(),
    })
    .where(eq(client.id, target.id));
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: enabled ? "client.portal_enabled" : "client.portal_disabled",
    entityType: "client",
    entityId: target.id,
    before: { portalEnabled: !enabled },
    after: { portalEnabled: enabled },
    context: auditContext(me),
  });
  return version;
}

// ---------------------------------------------------------------- client

/**
 * Enables the portal. The client needs a primary contact with an email, who
 * is granted access unless that email already has a record: access that staff
 * deactivated or removed earlier is never brought back here.
 */
export async function enablePortal(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number; emailSent: boolean | null }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(portalClientSchema, input);
  try {
    const { version, pending } = await db.transaction(async (tx) => {
      const { me, target } = await lockManagedClient(
        tx,
        actor,
        data.clientId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      if (target.portalEnabled) {
        throw conflict("The client portal is already enabled for this client.");
      }
      const contact = await primaryContactOf(tx, target.id);
      if (!contact?.email) {
        throw conflict(
          "The client portal needs a primary contact with an email address. Add one first.",
        );
      }
      const version = await setPortalEnabled(tx, me, target, true);
      const known = await lockAccessByEmail(tx, target.id, contact.email);
      const pending: PendingActivation | null = known
        ? null
        : await grantPortalAccess(tx, me, {
            clientId: target.id,
            clientName: target.name,
            email: contact.email,
            contactId: contact.id,
          });
      return { version, pending };
    });
    return {
      version,
      emailSent: pending && (await deliverActivationEmail(pending)),
    };
  } catch (e) {
    rethrowClientError(e);
  }
}

/** Disables the portal for every authorised email; the records are kept. */
export async function disablePortal(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(portalClientSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockManagedClient(
        tx,
        actor,
        data.clientId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      if (!target.portalEnabled) {
        throw conflict(
          "The client portal is already disabled for this client.",
        );
      }
      return { version: await setPortalEnabled(tx, me, target, false) };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}

// ---------------------------------------------------------------- access

/**
 * Authorises one more email. It need not be a contact's; when it is, the
 * contact is linked for reference only.
 */
export async function addPortalAccess(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ accessId: string; emailSent: boolean }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(addPortalAccessSchema, input);
  try {
    const pending = await db.transaction(async (tx) => {
      const { me, target } = await lockManagedClient(
        tx,
        actor,
        data.clientId,
        registry,
      );
      if (!target.portalEnabled) throw conflict(PORTAL_DISABLED_MESSAGE);
      const contact = await contactWithEmail(tx, target.id, data.email);
      return grantPortalAccess(tx, me, {
        clientId: target.id,
        clientName: target.name,
        email: data.email,
        contactId: contact?.id ?? null,
      });
    });
    return {
      accessId: pending.accessId,
      emailSent: await deliverActivationEmail(pending),
    };
  } catch (e) {
    rethrowClientError(e);
  }
}

type AccessChange = "deactivate" | "reactivate" | "remove";

const CHANGES: Record<
  AccessChange,
  {
    from: readonly PortalAccessStatus[];
    to: PortalAccessStatus;
    action: string;
    refused: string;
  }
> = {
  deactivate: {
    from: ["active"],
    to: "inactive",
    action: "client.portal_access_deactivated",
    refused: "Only active portal access can be deactivated.",
  },
  reactivate: {
    from: ["inactive"],
    to: "active",
    action: "client.portal_access_reactivated",
    refused:
      "Only deactivated portal access can be reactivated. Add a removed email again instead.",
  },
  remove: {
    from: ["active", "inactive"],
    to: "removed",
    action: "client.portal_access_removed",
    refused: "This portal access is already removed.",
  },
};

async function changeAccess(
  actor: Actor,
  kind: AccessChange,
  input: unknown,
  registry: Registry,
): Promise<{ version: number }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(portalAccessRefSchema, input);
  const change = CHANGES[kind];
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockManagedClient(
        tx,
        actor,
        data.clientId,
        registry,
        { allowArchived: kind !== "reactivate" },
      );
      if (kind === "reactivate" && !target.portalEnabled) {
        throw conflict(PORTAL_DISABLED_MESSAGE);
      }
      const access = await lockAccess(tx, data);
      if (!change.from.includes(access.status)) throw conflict(change.refused);
      const now = new Date();
      const version = access.version + 1;
      await tx
        .update(portalAccess)
        .set({
          status: change.to,
          ...(kind === "deactivate" ? { deactivatedAt: now } : {}),
          ...(kind === "reactivate" ? { deactivatedAt: null } : {}),
          ...(kind === "remove" ? { removedAt: now } : {}),
          version,
          updatedAt: now,
        })
        .where(eq(portalAccess.id, access.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: change.action,
        entityType: "client",
        entityId: target.id,
        before: { accessStatus: access.status },
        after: {
          accessId: access.id,
          email: access.email,
          accessStatus: change.to,
        },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}

export const deactivatePortalAccess = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => changeAccess(actor, "deactivate", input, registry);
export const reactivatePortalAccess = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => changeAccess(actor, "reactivate", input, registry);
export const removePortalAccess = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => changeAccess(actor, "remove", input, registry);

/**
 * Sends the activation email again. The version step makes a double
 * submission stale, so one click sends one email.
 */
export async function resendActivationEmail(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ emailSent: boolean }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(portalAccessRefSchema, input);
  try {
    const pending = await db.transaction(async (tx) => {
      const { me, target } = await lockManagedClient(
        tx,
        actor,
        data.clientId,
        registry,
      );
      if (!target.portalEnabled) throw conflict(PORTAL_DISABLED_MESSAGE);
      const access = await lockAccess(tx, data);
      if (access.status !== "active") {
        throw conflict(
          "The activation email can only be sent to an active email address.",
        );
      }
      const allowed = await consumePortalRateLimit(
        tx,
        `activation-resend:${access.id}`,
        { windowSeconds: 3600, max: MAX_RESENDS_PER_HOUR },
      );
      if (!allowed) {
        throw rateLimited(
          `The activation email can be resent at most ${MAX_RESENDS_PER_HOUR} times per hour. Try again later.`,
        );
      }
      await tx
        .update(portalAccess)
        .set({
          activationEmailStatus: "pending",
          version: access.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(portalAccess.id, access.id));
      const context = auditContext(me);
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "client.portal_email_resent",
        entityType: "client",
        entityId: target.id,
        before: { emailStatus: access.emailStatus },
        after: {
          accessId: access.id,
          email: access.email,
          emailStatus: "pending",
        },
        context,
      });
      return {
        accessId: access.id,
        clientId: target.id,
        clientName: target.name,
        email: access.email,
        actorUserId: me.userId,
        context,
      };
    });
    return { emailSent: await deliverActivationEmail(pending) };
  } catch (e) {
    rethrowClientError(e);
  }
}

// ---------------------------------------------------------------- read

export interface PortalAccessView {
  id: string;
  /** Absent without clients.fields.contact_details.read. */
  email?: string;
  contactName: string | null;
  contactPrimary: boolean;
  status: PortalAccessStatus;
  grantedByName: string | null;
  grantedAt: Date;
  activationEmailStatus: PortalEmailStatus;
  activationEmailSentAt: Date | null;
  lastLoginAt: Date | null;
  version: number;
}

export interface ClientPortal {
  enabled: boolean;
  archived: boolean;
  /** The client's version, for enabling and disabling. */
  clientVersion: number;
  url: string;
  access: PortalAccessView[];
  /** Active contacts whose email has no access record (managers only). */
  suggestions: { name: string; email: string }[];
  allowed: { manage: boolean };
}

/** The Portal tab of one client (portal.view inside the clients.view scope). */
export async function getClientPortal(
  actor: Actor,
  clientId: string,
  registry: Registry = appRegistry,
): Promise<ClientPortal> {
  authorize(actor, "portal.view", registry);
  const viewGrant = authorize(actor, "clients.view", registry);
  const id = parseInput(portalClientIdSchema, clientId);
  const c = await findClientInScope(db, actor, viewGrant, id, registry);
  if (!c) throw notFound("Client not found.");
  const manage =
    can(actor, MANAGE, registry) &&
    mayManageClient(actor, viewGrant, c.ownerUserId) &&
    seesEmails(actor, registry);

  const rows = await db
    .select({
      id: portalAccess.id,
      email: portalIdentity.email,
      contactName: clientContact.name,
      contactPrimary: sql<boolean>`coalesce(${clientContact.isPrimary}, false)`,
      status: portalAccess.status,
      grantedByName: user.name,
      grantedAt: portalAccess.grantedAt,
      activationEmailStatus: portalAccess.activationEmailStatus,
      activationEmailSentAt: portalAccess.activationEmailSentAt,
      lastLoginAt: portalIdentity.lastLoginAt,
      version: portalAccess.version,
    })
    .from(portalAccess)
    .innerJoin(portalIdentity, eq(portalIdentity.id, portalAccess.identityId))
    .leftJoin(
      // By current email, not by the stored link: an edited contact no longer
      // describes who holds this access.
      clientContact,
      and(
        eq(clientContact.clientId, portalAccess.clientId),
        eq(clientContact.email, portalIdentity.email),
      ),
    )
    .leftJoin(user, eq(user.id, portalAccess.grantedBy))
    .where(eq(portalAccess.clientId, id))
    .orderBy(asc(portalAccess.status), asc(portalIdentity.email));

  const suggestions = manage
    ? await db
        .select({
          name: clientContact.name,
          email: sql<string>`${clientContact.email}`,
        })
        .from(clientContact)
        .where(
          and(
            eq(clientContact.clientId, id),
            eq(clientContact.status, "active"),
            sql`${clientContact.email} is not null`,
            notExists(
              db
                .select({ one: sql`1` })
                .from(portalAccess)
                .innerJoin(
                  portalIdentity,
                  eq(portalIdentity.id, portalAccess.identityId),
                )
                .where(
                  and(
                    eq(portalAccess.clientId, clientContact.clientId),
                    eq(portalIdentity.email, clientContact.email),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(clientContact.name))
    : [];

  return {
    enabled: c.portalEnabled,
    archived: c.archivedAt !== null,
    clientVersion: c.version,
    url: portalUrl(),
    access: rows.map(
      (r) => maskFields(actor, "clients", r, registry) as PortalAccessView,
    ),
    suggestions,
    allowed: { manage },
  };
}
