// Client contacts: add, edit, deactivate, reactivate and change the primary
// contact. Contacts are reached only through their parent client, inside the
// actor's clients.view scope; a contact of an out-of-scope client is
// NOT_FOUND exactly like a missing one.
//
// Concurrency: every contact change locks the parent client row FOR UPDATE
// first (lockClientForChange), then the contact rows. All contact changes of
// one client therefore run one after another, and the "exactly one primary
// while active contacts exist" rule is decided on committed data. The
// database also enforces it (partial unique index, CHECK, and a deferred
// constraint trigger as a last line of defence).
//
// Primary contact rules:
// - the first active contact becomes primary automatically;
// - a primary contact must be active;
// - deactivating the primary needs a successor while other active contacts
//   remain; deactivating the last active contact leaves no primary;
// - a reactivated contact becomes primary only if there is none.
import "server-only";
import { and, eq, ne } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import {
  AppError,
  conflict,
  notFound,
  validation,
} from "@/server/core/authz/errors";
import { assertWritableFields, canField } from "@/server/core/authz/fields";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import {
  MODULE,
  lockClientForChange,
  rethrowClientError,
} from "./client-service";
import {
  type ContactRecord,
  contactClientId,
  contactWithEmail,
  lockContact,
  phoneOnlyDuplicate,
  primaryContactOf,
} from "./repository";
import { clientContact } from "./schema";
import {
  CONTACT_FIELDS,
  addContactSchema,
  contactRefSchema,
  deactivateContactSchema,
  presentKeys,
  updateContactSchema,
} from "./validation";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const KEY = "clients.manage_contacts";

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

function audit(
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

/** Rejects a duplicate email (inactive contacts included) or phone-only duplicate. */
async function assertNoDuplicateContact(
  tx: Tx,
  clientId: string,
  c: { name: string; email: string | null; phone: string | null },
  excludeContactId?: string,
) {
  if (c.email) {
    const dup = await contactWithEmail(tx, clientId, c.email, excludeContactId);
    if (dup) {
      throw conflict(
        dup.status === "inactive"
          ? "An inactive contact of this client already has this email address. Reactivate it instead."
          : "A contact with this email address already exists for this client.",
        {
          field: "email",
          existingContactId: dup.id,
          existingStatus: dup.status,
        },
      );
    }
  } else if (c.phone) {
    const dup = await phoneOnlyDuplicate(
      tx,
      clientId,
      c.name,
      c.phone,
      excludeContactId,
    );
    if (dup) {
      throw conflict("This contact already exists for this client.", {
        field: "phone",
        existingContactId: dup.id,
        existingStatus: dup.status,
      });
    }
  }
}

/**
 * Locks the parent client (in scope, not archived) and then the contact.
 * Both "no such contact" and "contact of a client you cannot see" are
 * NOT_FOUND.
 */
async function lockContactForChange(
  tx: Tx,
  actor: Actor,
  contactId: string,
  expectedVersion: number,
  registry: Registry,
) {
  const clientId = await contactClientId(tx, contactId);
  if (!clientId) throw notFound("Contact not found.");
  let locked;
  try {
    locked = await lockClientForChange(tx, actor, KEY, clientId, registry);
  } catch (e) {
    if (e instanceof Error && (e as { code?: string }).code === "NOT_FOUND") {
      throw notFound("Contact not found.");
    }
    throw e;
  }
  const contact = await lockContact(tx, clientId, contactId);
  if (!contact) throw notFound("Contact not found.");
  if (contact.version !== expectedVersion) {
    throw conflict(
      "This contact was changed by someone else. Reload and try again.",
    );
  }
  return { ...locked, contact };
}

// ---------------------------------------------------------------- add

export async function addContact(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ contactId: string; isPrimary: boolean }> {
  authorize(actor, KEY, registry);
  const data = parseInput(addContactSchema, input);
  const written = (["email", "phone"] as const).filter((k) => data[k] !== null);
  assertWritable(actor, written, registry);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockClientForChange(
        tx,
        actor,
        KEY,
        data.clientId,
        registry,
      );
      assertWritable(me, written, registry);
      await assertNoDuplicateContact(tx, target.id, data);
      const isPrimary = !(await primaryContactOf(tx, target.id));
      const [row] = await tx
        .insert(clientContact)
        .values({
          clientId: target.id,
          name: data.name,
          email: data.email,
          phone: data.phone,
          jobTitle: data.jobTitle,
          isPrimary,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: clientContact.id });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "client.contact_added",
        entityType: "client",
        entityId: target.id,
        after: audit({ id: row.id, ...data, isPrimary, status: "active" }),
        context: auditContext(me),
      });
      return { contactId: row.id, isPrimary };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}

// ---------------------------------------------------------------- update

/** Partial update: properties that are not sent stay unchanged. */
export async function updateContact(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(updateContactSchema, input);
  const keys = presentKeys(input, CONTACT_FIELDS);
  assertWritable(actor, keys, registry);
  try {
    return await db.transaction(async (tx) => {
      const { me, contact } = await lockContactForChange(
        tx,
        actor,
        data.contactId,
        data.expectedVersion,
        registry,
      );
      assertWritable(me, keys, registry);
      const next = {
        name: keys.includes("name") && data.name ? data.name : contact.name,
        email: keys.includes("email") ? data.email : contact.email,
        phone: keys.includes("phone") ? data.phone : contact.phone,
        jobTitle: keys.includes("jobTitle") ? data.jobTitle : contact.jobTitle,
      };
      // A contact's name is part of the phone-only uniqueness rule (name +
      // phone digits). Without read access to contact details, a rename
      // could reveal whether two hidden phone numbers match (through the
      // duplicate check or the unique index). Refusing only phone-only
      // contacts would reveal whether a contact has an email, so any name
      // change needs contact_details.read. Sending the unchanged name is fine.
      if (
        next.name !== contact.name &&
        !canField(me, MODULE, "contact_details", "read", registry)
      ) {
        throw new AppError(
          "FIELD_FORBIDDEN",
          "Changing a contact's name needs access to contact details.",
          { field: "name" },
        );
      }
      if (next.email === null && next.phone === null) {
        throw validation("Some values are not valid.", {
          issues: [
            {
              path: "email",
              message: "Enter an email address or a phone number.",
            },
          ],
        });
      }
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const k of CONTACT_FIELDS) {
        if (next[k] !== contact[k]) {
          before[k] = contact[k];
          after[k] = next[k];
        }
      }
      if (Object.keys(after).length === 0)
        return { changed: false, version: contact.version };
      await assertNoDuplicateContact(tx, contact.clientId, next, contact.id);
      const version = contact.version + 1;
      await tx
        .update(clientContact)
        .set({ ...next, version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(clientContact.id, contact.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "client.contact_updated",
        entityType: "client",
        entityId: contact.clientId,
        before: { contactId: contact.id, ...before },
        after: { contactId: contact.id, ...after },
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}

// ---------------------------------------------------------------- primary

async function makePrimary(
  tx: Tx,
  me: Actor,
  clientId: string,
  contactId: string,
) {
  const now = new Date();
  // Clear first: the partial unique index allows one primary at a time.
  const [old] = await tx
    .select({ id: clientContact.id, version: clientContact.version })
    .from(clientContact)
    .where(
      and(
        eq(clientContact.clientId, clientId),
        eq(clientContact.isPrimary, true),
        ne(clientContact.id, contactId),
      ),
    )
    .for("update");
  if (old) {
    await tx
      .update(clientContact)
      .set({
        isPrimary: false,
        version: old.version + 1,
        updatedBy: me.userId,
        updatedAt: now,
      })
      .where(eq(clientContact.id, old.id));
  }
  const [row] = await tx
    .select({ version: clientContact.version })
    .from(clientContact)
    .where(eq(clientContact.id, contactId));
  await tx
    .update(clientContact)
    .set({
      isPrimary: true,
      version: row.version + 1,
      updatedBy: me.userId,
      updatedAt: now,
    })
    .where(eq(clientContact.id, contactId));
  return old?.id ?? null;
}

export async function setPrimaryContact(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean }> {
  authorize(actor, KEY, registry);
  const data = parseInput(contactRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, contact } = await lockContactForChange(
        tx,
        actor,
        data.contactId,
        data.expectedVersion,
        registry,
      );
      if (contact.status !== "active") {
        throw conflict("Only an active contact can be the primary contact.");
      }
      if (contact.isPrimary) return { changed: false };
      const previous = await makePrimary(tx, me, contact.clientId, contact.id);
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "client.primary_contact_changed",
        entityType: "client",
        entityId: contact.clientId,
        before: { primaryContactId: previous },
        after: {
          primaryContactId: contact.id,
          primaryContactName: contact.name,
        },
        context: auditContext(me),
      });
      return { changed: true };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}

// ---------------------------------------------------------------- status

export async function deactivateContact(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ successorContactId: string | null }> {
  authorize(actor, KEY, registry);
  const data = parseInput(deactivateContactSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, contact } = await lockContactForChange(
        tx,
        actor,
        data.contactId,
        data.expectedVersion,
        registry,
      );
      if (contact.status !== "active")
        throw conflict("This contact is already inactive.");

      let successorId: string | null = null;
      if (contact.isPrimary) {
        const others = await tx
          .select({ id: clientContact.id })
          .from(clientContact)
          .where(
            and(
              eq(clientContact.clientId, contact.clientId),
              eq(clientContact.status, "active"),
              ne(clientContact.id, contact.id),
            ),
          )
          .for("update");
        if (others.length > 0) {
          if (
            !data.successorContactId ||
            !others.some((o) => o.id === data.successorContactId)
          ) {
            throw validation(
              "Choose another active contact to become the primary contact.",
              {
                field: "successorContactId",
                issues: [
                  {
                    path: "successorContactId",
                    message:
                      "Choose another active contact to become the primary contact.",
                  },
                ],
              },
            );
          }
          successorId = data.successorContactId;
        }
      }

      const now = new Date();
      await tx
        .update(clientContact)
        .set({
          status: "inactive",
          isPrimary: false,
          deactivatedAt: now,
          deactivatedBy: me.userId,
          version: contact.version + 1,
          updatedBy: me.userId,
          updatedAt: now,
        })
        .where(eq(clientContact.id, contact.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "client.contact_deactivated",
        entityType: "client",
        entityId: contact.clientId,
        before: {
          contactId: contact.id,
          status: "active",
          isPrimary: contact.isPrimary,
        },
        after: {
          contactId: contact.id,
          name: contact.name,
          status: "inactive",
          isPrimary: false,
        },
        context: auditContext(me),
      });
      if (successorId) {
        await makePrimary(tx, me, contact.clientId, successorId);
        await writeAudit(tx, {
          actorUserId: me.userId,
          actorType: "employee",
          action: "client.primary_contact_changed",
          entityType: "client",
          entityId: contact.clientId,
          before: { primaryContactId: contact.id },
          after: { primaryContactId: successorId },
          context: auditContext(me),
        });
      }
      return { successorContactId: successorId };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}

export async function reactivateContact(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ isPrimary: boolean }> {
  authorize(actor, KEY, registry);
  const data = parseInput(contactRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, contact } = await lockContactForChange(
        tx,
        actor,
        data.contactId,
        data.expectedVersion,
        registry,
      );
      if (contact.status === "active")
        throw conflict("This contact is already active.");
      const isPrimary = !(await primaryContactOf(tx, contact.clientId));
      const now = new Date();
      await tx
        .update(clientContact)
        .set({
          status: "active",
          isPrimary,
          deactivatedAt: null,
          deactivatedBy: null,
          version: contact.version + 1,
          updatedBy: me.userId,
          updatedAt: now,
        })
        .where(eq(clientContact.id, contact.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "client.contact_reactivated",
        entityType: "client",
        entityId: contact.clientId,
        before: { contactId: contact.id, status: "inactive" },
        after: {
          contactId: contact.id,
          name: contact.name,
          status: "active",
          isPrimary,
        },
        context: auditContext(me),
      });
      return { isPrimary };
    });
  } catch (e) {
    rethrowClientError(e);
  }
}
