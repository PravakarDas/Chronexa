// Client management: create, read, list, edit, activate, deactivate, archive
// and restore. Every mutation authorises the actor, re-reads them under lock
// inside the transaction (lockActor), finds the client inside the actor's
// clients.view scope with a row lock, applies field permissions, uses
// optimistic locking (client.version) and writes an audit entry in the same
// transaction. Clients are never deleted.
//
// Field permissions (clients.fields.*):
// - internal_notes: internalNotes. Its text is never written to the audit
//   log; only the fact that it changed.
// - contact_details: client phone and address, contact email and phone.
// Writes are checked on every property that is SENT (even unchanged or
// null), so a caller without access cannot probe a hidden value by
// comparing it. Reads are masked with maskFields(): hidden values never leave
// the server. Search covers protected values only for readers of the group,
// and sorting/filtering never use protected fields.
import "server-only";
import {
  type SQL,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  ilike,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { user } from "@/db/schema";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import {
  type Grant,
  authorize,
  can,
  grantOf,
} from "@/server/core/authz/authorize";
import {
  AppError,
  conflict,
  forbidden,
  notFound,
} from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  assertWritableFields,
  canField,
  maskFields,
} from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  auditContext,
  parseInput,
  translateDbError,
} from "@/server/core/service-utils";
import { employee, role } from "../access/schema";
import {
  CLIENT_OPEN_PROJECTS_GUARD_MESSAGE,
  clientHasOpenProjects,
} from "../projects/public-api";
import {
  type PendingActivation,
  deliverActivationEmail,
  grantPortalAccess,
  revokeClientPortal,
} from "../portal/public-api";
import {
  type Option,
  activeCountryOptions,
  allCountryOptions,
  assertSelectableCountry,
  assertSelectableReferenceItem,
  referenceOptions,
} from "../reference-data/options";
import { country, referenceItem } from "../reference-data/schema";
import {
  type ClientRecord,
  type ContactRecord,
  assertValidOwner,
  contactsOf,
  findClientInScope,
  sameNameClientsInScope,
} from "./repository";
import { mayManageClient } from "./public-api";
import { client, clientContact } from "./schema";
import {
  CLIENT_FIELDS,
  type ClientField,
  clientIdSchema,
  clientRefSchema,
  createClientSchema,
  listClientsSchema,
  presentKeys,
  updateClientSchema,
} from "./validation";

export const MODULE = "clients";
export const CLIENT_PAGE_SIZE = 25;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// ---------------------------------------------------------------- errors

type PgErrorFields = { code?: string; constraint?: string; message?: string };

function pgCode(e: unknown): PgErrorFields {
  const c = (e as { cause?: PgErrorFields })?.cause;
  const d = e as PgErrorFields;
  // The driver error is either the error itself or its cause (Drizzle wraps it).
  const pg = c?.code ? c : d;
  return {
    code: pg?.code,
    constraint: pg?.constraint,
    message: pg?.message,
  };
}

/**
 * Exact messages of the archived-client guards in migration 0005
 * (chronexa_client_guard, chronexa_client_contact_guard). A test triggers
 * both guards and checks these, so they stay in sync. Every other 42501
 * (other guards, a missing runtime grant) gets the generic message from
 * translateDbError, without database details.
 */
export const ARCHIVED_GUARD_MESSAGES: readonly string[] = [
  "An archived client is read-only; restore it first",
  "Contacts of an archived client cannot be changed",
];

/** Friendly messages for the client tables' constraints; others are generic. */
export function rethrowClientError(e: unknown): never {
  if (e instanceof AppError) throw e;
  const { code, constraint, message } = pgCode(e);
  if (code === "23505") {
    if (constraint === "client_contact_email_uq") {
      throw conflict(
        "A contact with this email address already exists for this client.",
        {
          field: "email",
        },
      );
    }
    if (constraint === "client_contact_phone_only_uq") {
      throw conflict("This contact already exists for this client.", {
        field: "phone",
      });
    }
    if (constraint === "client_contact_primary_uq") {
      throw conflict(
        "Another change happened at the same time. Please try again.",
      );
    }
  }
  if (
    code === "42501" &&
    message !== undefined &&
    ARCHIVED_GUARD_MESSAGES.includes(message)
  ) {
    throw conflict(ARCHIVED_MESSAGE);
  }
  if (code === "23514" && message === CLIENT_OPEN_PROJECTS_GUARD_MESSAGE) {
    throw conflict(OPEN_PROJECTS_MESSAGE);
  }
  translateDbError(e);
}

// ---------------------------------------------------------------- shared checks

const ARCHIVED_MESSAGE =
  "This client is archived and read-only. Restore it first.";

export const OPEN_PROJECTS_MESSAGE =
  "This client has open projects. Complete or cancel them before archiving the client.";

/**
 * Shared start of every client mutation: re-reads the actor under lock,
 * checks the action and clients.view, and locks the client inside the
 * actor's scope. Out-of-scope and missing clients are both NOT_FOUND.
 */
export async function lockClientForChange(
  tx: Tx,
  actor: Actor,
  key: string,
  clientId: string,
  registry: Registry,
  opts: { expectedVersion?: number; allowArchived?: boolean } = {},
): Promise<{ me: Actor; viewGrant: Grant; target: ClientRecord }> {
  const me = await lockActor(tx, actor, registry);
  authorize(me, key, registry);
  const viewGrant = authorize(me, "clients.view", registry);
  const target = await findClientInScope(
    tx,
    me,
    viewGrant,
    clientId,
    registry,
    true,
  );
  if (!target) throw notFound("Client not found.");
  // Access through project assignments (Assigned scope) is read-only:
  // changing a client needs clients.view at All or ownership of it.
  if (!mayManageClient(me, viewGrant, target.ownerUserId)) {
    throw forbidden(
      "You can view this client through a project, but only its owner or someone with access to all clients can change it.",
    );
  }
  if (target.archivedAt && !opts.allowArchived)
    throw conflict(ARCHIVED_MESSAGE);
  if (
    opts.expectedVersion !== undefined &&
    target.version !== opts.expectedVersion
  ) {
    throw conflict(
      "This client was changed by someone else. Reload and try again.",
    );
  }
  return { me, viewGrant, target };
}

/** Field-permission check on every property that is being written. */
function assertWritable(
  actor: Actor,
  props: readonly string[],
  registry: Registry,
) {
  assertWritableFields(
    actor,
    MODULE,
    Object.fromEntries(props.map((p) => [p, true])),
    registry,
  );
}

/** Changing (or choosing) an owner other than yourself needs clients.view at All. */
function assertMayChooseOwner(viewGrant: Grant) {
  if (viewGrant.scope !== "all") {
    throw forbidden("Changing a client's owner needs access to all clients.", {
      field: "ownerUserId",
    });
  }
}

async function assertNoDuplicateName(
  tx: Tx,
  me: Actor,
  viewGrant: Grant,
  name: string,
  registry: Registry,
  excludeClientId?: string,
) {
  const dups = await sameNameClientsInScope(
    tx,
    me,
    viewGrant,
    name,
    registry,
    excludeClientId,
  );
  if (dups.length > 0) {
    throw conflict(
      "A client with this name already exists. Check it is not the same client.",
      {
        reason: "possible_duplicate",
        field: "name",
        duplicates: dups.map((d) => ({
          id: d.id,
          code: d.code,
          name: d.name,
          status: d.archivedAt ? "archived" : d.status,
        })),
      },
    );
  }
}

/** New or changed references must be active options of the right category. */
async function assertSelectableReferences(
  tx: Tx,
  values: Partial<Record<ClientField, unknown>>,
  current?: Pick<
    ClientRecord,
    "countryCode" | "marketplaceId" | "preferredChannelId"
  >,
) {
  const changed = <
    K extends "countryCode" | "marketplaceId" | "preferredChannelId",
  >(
    k: K,
  ) =>
    Object.hasOwn(values, k) &&
    values[k] !== null &&
    values[k] !== undefined &&
    values[k] !== current?.[k];
  if (changed("countryCode"))
    await assertSelectableCountry(tx, values.countryCode as string);
  if (changed("marketplaceId")) {
    await assertSelectableReferenceItem(
      tx,
      "marketplace",
      values.marketplaceId as string,
      "marketplaceId",
    );
  }
  if (changed("preferredChannelId")) {
    await assertSelectableReferenceItem(
      tx,
      "contact_channel",
      values.preferredChannelId as string,
      "preferredChannelId",
    );
  }
}

/** Audit view of client properties: notes text is replaced by a marker. */
function auditValues(
  values: Partial<Record<ClientField, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (k === "internalNotes") continue;
    out[k] = v;
  }
  return out;
}

function contactAudit(
  c: Pick<
    ContactRecord,
    "id" | "name" | "email" | "phone" | "jobTitle" | "isPrimary" | "status"
  >,
) {
  return {
    contactId: c.id,
    name: c.name,
    email: c.email,
    phone: c.phone,
    jobTitle: c.jobTitle,
    isPrimary: c.isPrimary,
    status: c.status,
  };
}

// ---------------------------------------------------------------- create

export async function createClient(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  clientId: string;
  code: string;
  primaryContactId: string | null;
  /** Only when the portal was enabled: whether the activation email left. */
  portalEmailSent?: boolean;
}> {
  authorize(actor, "clients.create", registry);
  const data = parseInput(createClientSchema, input);

  const written = CLIENT_FIELDS.filter(
    (k) => data[k] !== null && data[k] !== undefined,
  );
  const checkFields = (me: Actor) => {
    assertWritable(me, written, registry);
    if (data.primaryContact) {
      // Adding a contact on the create form is contact management.
      authorize(me, "clients.manage_contacts", registry);
      assertWritable(
        me,
        ["email", "phone"].filter(
          (k) => data.primaryContact![k as "email" | "phone"] !== null,
        ),
        registry,
      );
    }
    if (data.enablePortal) authorize(me, "portal.manage_access", registry);
  };
  checkFields(actor);

  try {
    const { created, activation } = await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "clients.create", registry);
      const viewGrant = authorize(me, "clients.view", registry);
      checkFields(me);

      const ownerUserId = data.ownerUserId ?? me.userId;
      if (ownerUserId !== me.userId) {
        assertMayChooseOwner(viewGrant);
        await assertValidOwner(tx, ownerUserId);
      }
      await assertSelectableReferences(tx, data);
      if (data.enablePortal) {
        // A double submission waits here, then meets the duplicate-name check
        // below instead of creating a second client and a second email.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`portal-client:${data.name.toLowerCase()}`}, 0))`,
        );
      }
      if (!data.confirmDuplicate) {
        await assertNoDuplicateName(tx, me, viewGrant, data.name, registry);
      }

      const values = {
        type: data.type,
        name: data.name,
        countryCode: data.countryCode,
        website: data.website,
        industry: data.industry,
        address: data.address,
        phone: data.phone,
        preferredChannelId: data.preferredChannelId,
        marketplaceId: data.marketplaceId,
        internalNotes: data.internalNotes,
        clientSince: data.clientSince,
        ownerUserId,
      };
      const [row] = await tx
        .insert(client)
        .values({
          ...values,
          portalEnabled: data.enablePortal,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: client.id, code: client.code });

      let primaryContactId: string | null = null;
      if (data.primaryContact) {
        const [c] = await tx
          .insert(clientContact)
          .values({
            clientId: row.id,
            name: data.primaryContact.name,
            email: data.primaryContact.email,
            phone: data.primaryContact.phone,
            jobTitle: data.primaryContact.jobTitle,
            isPrimary: true,
            createdBy: me.userId,
            updatedBy: me.userId,
          })
          .returning({ id: clientContact.id });
        primaryContactId = c.id;
      }

      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "client.created",
        entityType: "client",
        entityId: row.id,
        after: {
          code: row.code,
          ...auditValues(values),
          status: "active",
          ...(data.internalNotes ? { internalNotesChanged: true } : {}),
          ...(primaryContactId ? { primaryContactId } : {}),
        },
        context: auditContext(me),
      });
      if (data.primaryContact && primaryContactId) {
        await writeAudit(tx, {
          actorUserId: me.userId,
          actorType: "employee",
          action: "client.contact_added",
          entityType: "client",
          entityId: row.id,
          after: contactAudit({
            id: primaryContactId,
            name: data.primaryContact.name,
            email: data.primaryContact.email,
            phone: data.primaryContact.phone,
            jobTitle: data.primaryContact.jobTitle,
            isPrimary: true,
            status: "active",
          }),
          context: auditContext(me),
        });
      }
      let activation: PendingActivation | null = null;
      if (data.enablePortal && data.primaryContact?.email) {
        await writeAudit(tx, {
          actorUserId: me.userId,
          actorType: "employee",
          action: "client.portal_enabled",
          entityType: "client",
          entityId: row.id,
          before: { portalEnabled: false },
          after: { portalEnabled: true },
          context: auditContext(me),
        });
        activation = await grantPortalAccess(tx, me, {
          clientId: row.id,
          clientName: data.name,
          email: data.primaryContact.email,
          contactId: primaryContactId,
        });
      }
      return {
        created: { clientId: row.id, code: row.code, primaryContactId },
        activation,
      };
    });
    if (!activation) return created;
    return {
      ...created,
      portalEmailSent: await deliverActivationEmail(activation),
    };
  } catch (e) {
    rethrowClientError(e);
  }
}

// ---------------------------------------------------------------- update

export async function updateClient(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, "clients.update", registry);
  const data = parseInput(updateClientSchema, input);
  const keys = presentKeys(input, CLIENT_FIELDS);
  assertWritable(actor, keys, registry);

  try {
    return await db.transaction(async (tx) => {
      const { me, viewGrant, target } = await lockClientForChange(
        tx,
        actor,
        "clients.update",
        data.clientId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      assertWritable(me, keys, registry);

      const values = data as unknown as Record<ClientField, unknown>;
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      const set: Record<string, unknown> = {};
      for (const k of keys) {
        const next = values[k] ?? null;
        if ((k === "type" || k === "name") && next === null) continue;
        if (next === (target as Record<string, unknown>)[k]) continue;
        set[k] = next;
        if (k === "internalNotes") {
          after.internalNotesChanged = true;
        } else {
          before[k] = (target as Record<string, unknown>)[k];
          after[k] = next;
        }
      }
      if (Object.keys(set).length === 0) {
        return { changed: false, version: target.version };
      }
      if (Object.hasOwn(set, "ownerUserId")) {
        assertMayChooseOwner(viewGrant);
        if (set.ownerUserId === null) {
          throw conflict("A client must have an owner.", {
            field: "ownerUserId",
          });
        }
        await assertValidOwner(tx, set.ownerUserId as string);
        const names = await tx
          .select({ id: user.id, name: user.name })
          .from(user)
          .where(
            or(
              eq(user.id, set.ownerUserId as string),
              target.ownerUserId ? eq(user.id, target.ownerUserId) : undefined,
            ),
          );
        const nameOf = (id: string | null) =>
          names.find((n) => n.id === id)?.name ?? null;
        before.ownerName = nameOf(target.ownerUserId);
        after.ownerName = nameOf(set.ownerUserId as string);
      }
      await assertSelectableReferences(
        tx,
        set as Partial<Record<ClientField, unknown>>,
        target,
      );
      if (Object.hasOwn(set, "name") && !data.confirmDuplicate) {
        const sameIgnoringCase =
          (set.name as string).toLowerCase() === target.name.toLowerCase();
        if (!sameIgnoringCase) {
          await assertNoDuplicateName(
            tx,
            me,
            viewGrant,
            set.name as string,
            registry,
            target.id,
          );
        }
      }

      const version = target.version + 1;
      await tx
        .update(client)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(client.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action:
          Object.hasOwn(set, "ownerUserId") && Object.keys(set).length === 1
            ? "client.owner_changed"
            : "client.updated",
        entityType: "client",
        entityId: target.id,
        before,
        after,
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}

// ---------------------------------------------------------------- lifecycle

type Lifecycle = "activate" | "deactivate" | "archive" | "restore";

const LIFECYCLE_KEY: Record<Lifecycle, string> = {
  activate: "clients.activate",
  deactivate: "clients.deactivate",
  archive: "clients.archive",
  restore: "clients.restore",
};

async function changeLifecycle(
  actor: Actor,
  kind: Lifecycle,
  input: unknown,
  registry: Registry,
): Promise<{ version: number }> {
  authorize(actor, LIFECYCLE_KEY[kind], registry);
  const data = parseInput(clientRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockClientForChange(
        tx,
        actor,
        LIFECYCLE_KEY[kind],
        data.clientId,
        registry,
        {
          expectedVersion: data.expectedVersion,
          // Archiving an archived client gets a clear message below.
          allowArchived: kind === "restore" || kind === "archive",
        },
      );
      const now = new Date();
      let set: Partial<typeof client.$inferInsert>;
      let before: Record<string, unknown>;
      let after: Record<string, unknown>;
      switch (kind) {
        case "deactivate":
          if (target.status === "inactive")
            throw conflict("This client is already inactive.");
          set = {
            status: "inactive",
            deactivatedAt: now,
            deactivatedBy: me.userId,
          };
          before = { status: "active" };
          after = { status: "inactive" };
          break;
        case "activate":
          if (target.status === "active")
            throw conflict("This client is already active.");
          set = { status: "active", deactivatedAt: null, deactivatedBy: null };
          before = { status: "inactive" };
          after = { status: "active" };
          break;
        case "archive":
          if (target.archivedAt)
            throw conflict("This client is already archived.");
          // The client row is locked FOR UPDATE, so no project can be
          // created or reopened for it until this transaction ends. The
          // message names no projects and no count: the actor may not be
          // allowed to see them.
          if (await clientHasOpenProjects(tx, target.id))
            throw conflict(OPEN_PROJECTS_MESSAGE);
          set = {
            status: "inactive",
            deactivatedAt: target.deactivatedAt ?? now,
            deactivatedBy: target.deactivatedAt ? undefined : me.userId,
            archivedAt: now,
            archivedBy: me.userId,
            // The database does this too; restoring never turns it back on.
            portalEnabled: false,
          };
          before = { status: target.status, archived: false };
          after = { status: "inactive", archived: true };
          if (target.portalEnabled) {
            before.portalEnabled = true;
            after.portalEnabled = false;
          }
          break;
        case "restore":
          if (!target.archivedAt)
            throw conflict("This client is not archived.");
          // Returns as inactive; activation is a separate action.
          set = { archivedAt: null, archivedBy: null };
          before = { archived: true };
          after = { archived: false, status: "inactive" };
          break;
      }
      const version = target.version + 1;
      await tx
        .update(client)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: now })
        .where(eq(client.id, target.id));
      if (kind === "archive" && target.portalEnabled) {
        await revokeClientPortal(tx, me, target.id, "Client archived");
      }
      const action = {
        activate: "client.activated",
        deactivate: "client.deactivated",
        archive: "client.archived",
        restore: "client.restored",
      }[kind];
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action,
        entityType: "client",
        entityId: target.id,
        before,
        after,
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}

export const activateClient = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => changeLifecycle(actor, "activate", input, registry);
export const deactivateClient = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => changeLifecycle(actor, "deactivate", input, registry);
export const archiveClient = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => changeLifecycle(actor, "archive", input, registry);
export const restoreClient = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => changeLifecycle(actor, "restore", input, registry);

// ---------------------------------------------------------------- read

export interface FieldAccess {
  notesRead: boolean;
  notesEdit: boolean;
  contactRead: boolean;
  contactEdit: boolean;
}

export function fieldAccess(
  actor: Actor,
  registry: Registry = appRegistry,
): FieldAccess {
  return {
    notesRead: canField(actor, MODULE, "internal_notes", "read", registry),
    notesEdit: canField(actor, MODULE, "internal_notes", "edit", registry),
    contactRead: canField(actor, MODULE, "contact_details", "read", registry),
    contactEdit: canField(actor, MODULE, "contact_details", "edit", registry),
  };
}

export interface ContactView {
  id: string;
  name: string;
  /** Absent without clients.fields.contact_details.read. */
  email?: string | null;
  phone?: string | null;
  jobTitle: string | null;
  isPrimary: boolean;
  status: "active" | "inactive";
  version: number;
}

export interface RefView {
  id: string;
  label: string;
  active: boolean;
}

export interface ClientDetail {
  id: string;
  code: string;
  type: "individual" | "company";
  name: string;
  countryCode: string | null;
  countryName: string | null;
  countryActive: boolean;
  website: string | null;
  industry: string | null;
  /** Absent without clients.fields.contact_details.read. */
  address?: string | null;
  phone?: string | null;
  /** Absent without clients.fields.internal_notes.read. */
  internalNotes?: string | null;
  preferredChannel: RefView | null;
  marketplace: RefView | null;
  clientSince: string | null;
  owner: { userId: string; name: string } | null;
  status: "active" | "inactive";
  archived: boolean;
  archivedAt: Date | null;
  deactivatedAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  contacts: ContactView[];
  fields: FieldAccess;
  /** Hints for the UI; every service re-checks on submit. */
  allowed: {
    update: boolean;
    changeOwner: boolean;
    manageContacts: boolean;
    activate: boolean;
    deactivate: boolean;
    archive: boolean;
    restore: boolean;
    viewActivity: boolean;
    /** projects.create, and the client accepts new projects from this actor. */
    createProject: boolean;
  };
}

const marketplaceRef = alias(referenceItem, "marketplace_ref");
const channelRef = alias(referenceItem, "channel_ref");
const ownerUser = alias(user, "owner_user");

export async function getClient(
  actor: Actor,
  clientId: string,
  registry: Registry = appRegistry,
): Promise<ClientDetail> {
  const viewGrant = authorize(actor, "clients.view", registry);
  const id = parseInput(clientIdSchema, clientId);
  const [row] = await db
    .select({
      c: client,
      countryName: country.name,
      countryActive: country.isActive,
      marketplaceLabel: marketplaceRef.label,
      marketplaceActive: marketplaceRef.isActive,
      marketplaceArchived: marketplaceRef.archivedAt,
      channelLabel: channelRef.label,
      channelActive: channelRef.isActive,
      channelArchived: channelRef.archivedAt,
      ownerName: ownerUser.name,
    })
    .from(client)
    .leftJoin(country, eq(country.code, client.countryCode))
    .leftJoin(marketplaceRef, eq(marketplaceRef.id, client.marketplaceId))
    .leftJoin(channelRef, eq(channelRef.id, client.preferredChannelId))
    .leftJoin(ownerUser, eq(ownerUser.id, client.ownerUserId))
    .where(and(eq(client.id, id), scopeWhere(actor, viewGrant, registry)))
    .limit(1);
  if (!row) throw notFound("Client not found.");
  const c = row.c;
  const contacts = await contactsOf(db, c.id);
  const archived = c.archivedAt !== null;
  const manageable = mayManageClient(actor, viewGrant, c.ownerUserId);
  const allowed = (key: string) =>
    !archived && manageable && can(actor, key, registry);

  const detail = {
    id: c.id,
    code: c.code,
    type: c.type,
    name: c.name,
    countryCode: c.countryCode,
    countryName: row.countryName,
    countryActive: row.countryActive ?? false,
    website: c.website,
    industry: c.industry,
    address: c.address,
    phone: c.phone,
    internalNotes: c.internalNotes,
    preferredChannel: c.preferredChannelId
      ? {
          id: c.preferredChannelId,
          label: row.channelLabel ?? "",
          active: !!row.channelActive && !row.channelArchived,
        }
      : null,
    marketplace: c.marketplaceId
      ? {
          id: c.marketplaceId,
          label: row.marketplaceLabel ?? "",
          active: !!row.marketplaceActive && !row.marketplaceArchived,
        }
      : null,
    clientSince: c.clientSince,
    owner: c.ownerUserId
      ? { userId: c.ownerUserId, name: row.ownerName ?? "" }
      : null,
    status: c.status,
    archived,
    archivedAt: c.archivedAt,
    deactivatedAt: c.deactivatedAt,
    version: c.version,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
  return {
    ...(maskFields(actor, MODULE, detail, registry) as typeof detail),
    contacts: contacts.map(
      (ct) =>
        maskFields(
          actor,
          MODULE,
          {
            id: ct.id,
            name: ct.name,
            email: ct.email,
            phone: ct.phone,
            jobTitle: ct.jobTitle,
            isPrimary: ct.isPrimary,
            status: ct.status,
            version: ct.version,
          },
          registry,
        ) as ContactView,
    ),
    fields: fieldAccess(actor, registry),
    allowed: {
      update: allowed("clients.update"),
      changeOwner: allowed("clients.update") && viewGrant.scope === "all",
      manageContacts: allowed("clients.manage_contacts"),
      activate: allowed("clients.activate") && c.status === "inactive",
      deactivate: allowed("clients.deactivate") && c.status === "active",
      archive: allowed("clients.archive"),
      restore:
        archived && manageable && can(actor, "clients.restore", registry),
      viewActivity: can(actor, "clients.view_activity", registry),
      // Same rule as assertClientForNewProject: owner or clients.view at All.
      createProject: allowed("projects.create") && c.status === "active",
    },
  };
}

// ---------------------------------------------------------------- list

export interface ClientRow {
  id: string;
  code: string;
  name: string;
  type: "individual" | "company";
  countryCode: string | null;
  countryName: string | null;
  marketplaceLabel: string | null;
  status: "active" | "inactive";
  archived: boolean;
  clientSince: string | null;
  createdAt: Date;
  ownerName: string | null;
  primaryContactName: string | null;
  /** Absent without clients.fields.contact_details.read. */
  primaryContactEmail?: string | null;
  primaryContactPhone?: string | null;
}

const primaryContact = alias(clientContact, "primary_contact");
const searchContact = alias(clientContact, "search_contact");

function escapeLike(s: string) {
  return `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
}

export async function listClients(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  rows: ClientRow[];
  total: number;
  page: number;
  pageSize: number;
  scope: Grant["scope"];
}> {
  const grant = authorize(actor, "clients.view", registry);
  const f = parseInput(listClientsSchema, input);
  // Sorting and filtering use only unprotected properties; checked anyway so
  // a future sort option cannot silently expose a protected field.
  assertQueryableFields(
    actor,
    MODULE,
    [f.sort, "countryCode", "marketplaceId", "type", "status"],
    registry,
  );
  const contactRead = canField(
    actor,
    MODULE,
    "contact_details",
    "read",
    registry,
  );

  const conds: (SQL | undefined)[] = [scopeWhere(actor, grant, registry)];
  switch (f.status) {
    case "current":
      conds.push(isNull(client.archivedAt));
      break;
    case "active":
      conds.push(eq(client.status, "active"), isNull(client.archivedAt));
      break;
    case "inactive":
      conds.push(eq(client.status, "inactive"), isNull(client.archivedAt));
      break;
    case "archived":
      conds.push(isNotNull(client.archivedAt));
      break;
    case "all":
      break;
  }
  if (f.countryCode) conds.push(eq(client.countryCode, f.countryCode));
  if (f.marketplaceId) conds.push(eq(client.marketplaceId, f.marketplaceId));
  if (f.type) conds.push(eq(client.type, f.type));
  if (f.search) {
    const term = escapeLike(f.search);
    // Protected values (contact email and phone, client phone) are searched
    // only for readers of contact_details, so results and counts reveal
    // nothing hidden. Internal notes are never searched.
    const contactMatch = contactRead
      ? or(
          ilike(searchContact.name, term),
          ilike(searchContact.email, term),
          ilike(searchContact.phone, term),
        )
      : ilike(searchContact.name, term);
    conds.push(
      or(
        ilike(client.name, term),
        ilike(client.code, term),
        contactRead ? ilike(client.phone, term) : undefined,
        // Query builder, not a raw template: an aliased table only renders as
        // `"client_contact" "search_contact"` in a builder FROM clause.
        exists(
          db
            .select({ one: sql`1` })
            .from(searchContact)
            .where(and(eq(searchContact.clientId, client.id), contactMatch)),
        ),
      ),
    );
  }
  const where = and(...conds.filter((c): c is SQL => c !== undefined));

  const [{ total }] = await db
    .select({ total: count() })
    .from(client)
    .where(where);

  const dir = f.dir === "desc" ? desc : asc;
  const order: SQL[] = {
    name: [dir(sql`lower(${client.name})`)],
    // CL-100000 sorts after CL-99999.
    code: [dir(sql`length(${client.code})`), dir(client.code)],
    country: [
      dir(sql`coalesce(${country.name}, '')`),
      asc(sql`lower(${client.name})`),
    ],
    clientSince: [
      sql`${client.clientSince} ${sql.raw(f.dir === "desc" ? "desc" : "asc")} nulls last`,
    ],
    createdAt: [dir(client.createdAt)],
  }[f.sort];

  const raw = await db
    .select({
      id: client.id,
      code: client.code,
      name: client.name,
      type: client.type,
      countryCode: client.countryCode,
      countryName: country.name,
      marketplaceLabel: marketplaceRef.label,
      status: client.status,
      archivedAt: client.archivedAt,
      clientSince: client.clientSince,
      createdAt: client.createdAt,
      ownerName: ownerUser.name,
      primaryContactName: primaryContact.name,
      primaryContactEmail: primaryContact.email,
      primaryContactPhone: primaryContact.phone,
    })
    .from(client)
    .leftJoin(country, eq(country.code, client.countryCode))
    .leftJoin(marketplaceRef, eq(marketplaceRef.id, client.marketplaceId))
    .leftJoin(ownerUser, eq(ownerUser.id, client.ownerUserId))
    .leftJoin(
      primaryContact,
      and(
        eq(primaryContact.clientId, client.id),
        eq(primaryContact.isPrimary, true),
      ),
    )
    .where(where)
    .orderBy(...order, asc(client.id))
    .limit(CLIENT_PAGE_SIZE)
    .offset((f.page - 1) * CLIENT_PAGE_SIZE);

  const rows = raw.map(({ archivedAt, ...r }) =>
    maskFields(
      actor,
      MODULE,
      { ...r, archived: archivedAt !== null },
      registry,
    ),
  ) as ClientRow[];
  return {
    rows,
    total: Number(total),
    page: f.page,
    pageSize: CLIENT_PAGE_SIZE,
    scope: grant.scope,
  };
}

// ---------------------------------------------------------------- options

/** Filter options for the directory (any clients.view holder). */
export async function clientFilterOptions(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<{ countries: Option[]; marketplaces: Option[] }> {
  authorize(actor, "clients.view", registry);
  return {
    countries: await allCountryOptions(db),
    marketplaces: await referenceOptions(db, "marketplace", {
      includeInactive: true,
    }),
  };
}

/**
 * Options for the create/edit form: active countries and items only, and
 * possible owners for actors who may choose one. Needs clients.create or
 * clients.update; never settings permissions.
 */
export async function clientFormOptions(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<{
  countries: Option[];
  marketplaces: Option[];
  channels: Option[];
  owners: Option[] | null;
}> {
  if (
    !can(actor, "clients.create", registry) &&
    !can(actor, "clients.update", registry)
  ) {
    authorize(actor, "clients.update", registry);
  }
  const viewGrant = grantOf(actor, "clients.view", registry);
  return {
    countries: await activeCountryOptions(db),
    marketplaces: await referenceOptions(db, "marketplace"),
    channels: await referenceOptions(db, "contact_channel"),
    owners: viewGrant?.scope === "all" ? await ownerOptions() : null,
  };
}

/** Active employees with an active role: the only valid new owners. */
async function ownerOptions(): Promise<Option[]> {
  const rows = await db
    .select({ id: user.id, name: user.name })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .innerJoin(role, eq(role.id, employee.roleId))
    .where(
      and(
        eq(employee.status, "active"),
        eq(role.isActive, true),
        isNull(role.archivedAt),
      ),
    )
    .orderBy(asc(user.name));
  return rows.map((r) => ({ value: r.id, label: r.name, active: true }));
}
