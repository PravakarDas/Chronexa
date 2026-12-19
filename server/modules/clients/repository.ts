// Database access for clients and contacts. No authorization here: services
// call these after authorize(), inside their transactions. Every lookup of a
// client applies the caller's record scope, and contacts are only ever
// reached through a client found that way.
import "server-only";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import type { Actor } from "@/server/core/authz/actor";
import type { Grant } from "@/server/core/authz/authorize";
import { conflict } from "@/server/core/authz/errors";
import { scopeWhere } from "@/server/core/authz/scope";
import type { Registry } from "@/server/core/registry";
import { employee, role } from "../access/schema";
import { client, clientContact } from "./schema";

export const clientColumns = {
  id: client.id,
  code: client.code,
  type: client.type,
  name: client.name,
  countryCode: client.countryCode,
  website: client.website,
  industry: client.industry,
  address: client.address,
  phone: client.phone,
  preferredChannelId: client.preferredChannelId,
  marketplaceId: client.marketplaceId,
  internalNotes: client.internalNotes,
  clientSince: client.clientSince,
  ownerUserId: client.ownerUserId,
  status: client.status,
  deactivatedAt: client.deactivatedAt,
  archivedAt: client.archivedAt,
  portalEnabled: client.portalEnabled,
  version: client.version,
  createdBy: client.createdBy,
  createdAt: client.createdAt,
  updatedAt: client.updatedAt,
};

/** One client inside the grant's scope; optionally locked FOR UPDATE. */
export async function findClientInScope(
  tx: DbExecutor,
  actor: Actor,
  grant: Grant,
  clientId: string,
  registry: Registry,
  lock = false,
) {
  const q = tx
    .select(clientColumns)
    .from(client)
    .where(and(eq(client.id, clientId), scopeWhere(actor, grant, registry)))
    .limit(1);
  const rows = lock ? await q.for("update") : await q;
  return rows[0];
}

export type ClientRecord = NonNullable<
  Awaited<ReturnType<typeof findClientInScope>>
>;

export const contactColumns = {
  id: clientContact.id,
  clientId: clientContact.clientId,
  name: clientContact.name,
  email: clientContact.email,
  phone: clientContact.phone,
  jobTitle: clientContact.jobTitle,
  isPrimary: clientContact.isPrimary,
  status: clientContact.status,
  deactivatedAt: clientContact.deactivatedAt,
  version: clientContact.version,
  createdAt: clientContact.createdAt,
  updatedAt: clientContact.updatedAt,
};

/** The client a contact belongs to (unscoped; the caller then scopes the client). */
export async function contactClientId(
  tx: DbExecutor,
  contactId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ clientId: clientContact.clientId })
    .from(clientContact)
    .where(eq(clientContact.id, contactId))
    .limit(1);
  return row?.clientId;
}

/** A contact of a known client, locked FOR UPDATE. */
export async function lockContact(
  tx: DbExecutor,
  clientId: string,
  contactId: string,
) {
  const [row] = await tx
    .select(contactColumns)
    .from(clientContact)
    .where(
      and(
        eq(clientContact.id, contactId),
        eq(clientContact.clientId, clientId),
      ),
    )
    .for("update");
  return row;
}

/** Every contact of a client: primary first, then active, then by name. */
export async function contactsOf(tx: DbExecutor, clientId: string) {
  return tx
    .select(contactColumns)
    .from(clientContact)
    .where(eq(clientContact.clientId, clientId))
    .orderBy(
      desc(clientContact.isPrimary),
      asc(clientContact.status),
      asc(sql`lower(${clientContact.name})`),
    );
}

export type ContactRecord = Awaited<ReturnType<typeof contactsOf>>[number];

export async function primaryContactOf(tx: DbExecutor, clientId: string) {
  const [row] = await tx
    .select(contactColumns)
    .from(clientContact)
    .where(
      and(
        eq(clientContact.clientId, clientId),
        eq(clientContact.isPrimary, true),
      ),
    )
    .limit(1);
  return row;
}

/** A contact of the same client with this (normalised) email, if any. */
export async function contactWithEmail(
  tx: DbExecutor,
  clientId: string,
  email: string,
  excludeContactId?: string,
) {
  const [row] = await tx
    .select({ id: clientContact.id, status: clientContact.status })
    .from(clientContact)
    .where(
      and(
        eq(clientContact.clientId, clientId),
        eq(clientContact.email, email),
        excludeContactId
          ? sql`${clientContact.id} <> ${excludeContactId}`
          : undefined,
      ),
    )
    .limit(1);
  return row;
}

/** A phone-only contact of the same client with this name and number. */
export async function phoneOnlyDuplicate(
  tx: DbExecutor,
  clientId: string,
  name: string,
  phone: string,
  excludeContactId?: string,
) {
  const [row] = await tx
    .select({ id: clientContact.id, status: clientContact.status })
    .from(clientContact)
    .where(
      and(
        eq(clientContact.clientId, clientId),
        sql`${clientContact.email} is null`,
        sql`lower(${clientContact.name}) = lower(${name})`,
        sql`regexp_replace(${clientContact.phone}, '[^0-9]', '', 'g') = ${phone.replace(/\D/g, "")}`,
        excludeContactId
          ? sql`${clientContact.id} <> ${excludeContactId}`
          : undefined,
      ),
    )
    .limit(1);
  return row;
}

/**
 * Clients with the same name (ignoring case) inside the caller's scope only.
 * Clients outside the scope are never counted or returned, so the warning
 * reveals nothing the caller could not already see.
 */
export async function sameNameClientsInScope(
  tx: DbExecutor,
  actor: Actor,
  viewGrant: Grant,
  name: string,
  registry: Registry,
  excludeClientId?: string,
) {
  return tx
    .select({
      id: client.id,
      code: client.code,
      name: client.name,
      status: client.status,
      archivedAt: client.archivedAt,
    })
    .from(client)
    .where(
      and(
        sql`lower(${client.name}) = lower(${name})`,
        scopeWhere(actor, viewGrant, registry),
        excludeClientId ? sql`${client.id} <> ${excludeClientId}` : undefined,
      ),
    )
    .orderBy(asc(client.createdAt))
    .limit(5);
}

/**
 * New owners must be active employees holding an active, non-archived role.
 * Locks the employee row (FOR SHARE) so a concurrent deactivation waits.
 */
export async function assertValidOwner(
  tx: DbExecutor,
  userId: string,
): Promise<void> {
  const [row] = await tx
    .select({
      status: employee.status,
      roleActive: role.isActive,
      roleArchivedAt: role.archivedAt,
    })
    .from(employee)
    .innerJoin(role, eq(role.id, employee.roleId))
    .where(eq(employee.userId, userId))
    .for("share", { of: employee });
  if (
    !row ||
    row.status !== "active" ||
    !row.roleActive ||
    row.roleArchivedAt
  ) {
    throw conflict("Choose an active employee as the owner.", {
      field: "ownerUserId",
    });
  }
}
