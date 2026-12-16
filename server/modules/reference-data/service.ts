// Reference data management (Administration → Reference data). Uses the
// core settings permissions: settings.view to read the management lists,
// settings.manage to change them. Every change re-reads the actor under lock,
// uses optimistic locking and writes an audit entry in the same transaction.
// Nothing here is ever deleted: items are deactivated or archived, countries
// are deactivated.
//
// Forms of other modules read the active options through ./options.ts after
// authorising their own action; they never need settings permissions.
import "server-only";
import { and, asc, count, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { AppError, conflict, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  auditContext,
  parseInput,
  translateDbError,
} from "@/server/core/service-utils";
import type { ReferenceCategory } from "./categories";
import { country, referenceItem } from "./schema";
import {
  createReferenceItemSchema,
  listCountriesSchema,
  listReferenceItemsSchema,
  referenceItemRefSchema,
  setCountryActiveSchema,
  setReferenceItemActiveSchema,
  updateReferenceItemSchema,
} from "./validation";

export const COUNTRY_PAGE_SIZE = 50;

function isUniqueViolation(e: unknown): boolean {
  const code =
    (e as { cause?: { code?: string } })?.cause?.code ??
    (e as { code?: string })?.code;
  return code === "23505";
}

function rethrow(e: unknown): never {
  if (e instanceof AppError) throw e;
  if (isUniqueViolation(e)) {
    throw conflict("An item with this name already exists in this list.", {
      field: "label",
    });
  }
  translateDbError(e);
}

// ---------------------------------------------------------------- countries

export interface CountryRow {
  code: string;
  name: string;
  isActive: boolean;
  version: number;
}

export async function listCountries(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  rows: CountryRow[];
  total: number;
  page: number;
  pageSize: number;
}> {
  authorize(actor, "settings.view", registry);
  const f = parseInput(listCountriesSchema, input);
  const conds = [];
  if (f.status === "active") conds.push(eq(country.isActive, true));
  if (f.status === "inactive") conds.push(eq(country.isActive, false));
  if (f.search) {
    const term = `%${f.search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    conds.push(or(ilike(country.name, term), ilike(country.code, term)));
  }
  const where = conds.length ? and(...conds) : undefined;
  const [{ total }] = await db
    .select({ total: count() })
    .from(country)
    .where(where);
  const rows = await db
    .select({
      code: country.code,
      name: country.name,
      isActive: country.isActive,
      version: country.version,
    })
    .from(country)
    .where(where)
    .orderBy(asc(country.name))
    .limit(COUNTRY_PAGE_SIZE)
    .offset((f.page - 1) * COUNTRY_PAGE_SIZE);
  return {
    rows,
    total: Number(total),
    page: f.page,
    pageSize: COUNTRY_PAGE_SIZE,
  };
}

/**
 * Activates or deactivates a country. Deactivated countries stay on the
 * records that already use them; they are only removed from selection lists.
 */
export async function setCountryActive(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, "settings.manage", registry);
  const data = parseInput(setCountryActiveSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "settings.manage", registry);
      const [row] = await tx
        .select()
        .from(country)
        .where(eq(country.code, data.code))
        .for("update");
      if (!row) throw notFound("Country not found.");
      if (row.version !== data.expectedVersion) {
        throw conflict(
          "This country was changed by someone else. Reload and try again.",
        );
      }
      if (row.isActive === data.active) {
        return { changed: false, version: row.version };
      }
      const version = row.version + 1;
      await tx
        .update(country)
        .set({ isActive: data.active, version, updatedAt: new Date() })
        .where(eq(country.code, row.code));
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: data.active ? "country.activated" : "country.deactivated",
        entityType: "country",
        entityId: row.code,
        before: { isActive: row.isActive },
        after: { isActive: data.active, name: row.name },
        context: auditContext(actor),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrow(e);
  }
}

// ---------------------------------------------------------------- items

export interface ReferenceItemRow {
  id: string;
  category: string;
  label: string;
  description: string | null;
  sortOrder: number;
  isActive: boolean;
  archivedAt: Date | null;
  version: number;
}

export async function listReferenceItems(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<ReferenceItemRow[]> {
  authorize(actor, "settings.view", registry);
  const f = parseInput(listReferenceItemsSchema, input);
  return db
    .select({
      id: referenceItem.id,
      category: referenceItem.category,
      label: referenceItem.label,
      description: referenceItem.description,
      sortOrder: referenceItem.sortOrder,
      isActive: referenceItem.isActive,
      archivedAt: referenceItem.archivedAt,
      version: referenceItem.version,
    })
    .from(referenceItem)
    .where(
      and(
        eq(referenceItem.category, f.category),
        f.includeArchived ? undefined : isNull(referenceItem.archivedAt),
      ),
    )
    .orderBy(
      sql`${referenceItem.archivedAt} is not null`,
      asc(referenceItem.sortOrder),
      asc(sql`lower(${referenceItem.label})`),
    );
}

export async function createReferenceItem(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ id: string }> {
  authorize(actor, "settings.manage", registry);
  const data = parseInput(createReferenceItemSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "settings.manage", registry);
      const [dup] = await tx
        .select({ id: referenceItem.id })
        .from(referenceItem)
        .where(
          and(
            eq(referenceItem.category, data.category),
            sql`lower(${referenceItem.label}) = lower(${data.label})`,
          ),
        )
        .limit(1);
      if (dup) {
        throw conflict(
          "An item with this name already exists in this list (it may be archived).",
          { field: "label" },
        );
      }
      const [row] = await tx
        .insert(referenceItem)
        .values({
          category: data.category,
          label: data.label,
          description: data.description,
          sortOrder: data.sortOrder,
          createdBy: actor.userId,
          updatedBy: actor.userId,
        })
        .returning({ id: referenceItem.id });
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "reference_item.created",
        entityType: "reference_item",
        entityId: row.id,
        after: {
          category: data.category,
          label: data.label,
          description: data.description,
          sortOrder: data.sortOrder,
        },
        context: auditContext(actor),
      });
      return { id: row.id };
    });
  } catch (e) {
    rethrow(e);
  }
}

async function lockItem(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  actor: Actor,
  id: string,
  expectedVersion: number,
  registry: Registry,
  opts: { allowArchived?: boolean } = {},
) {
  const me = await lockActor(tx, actor, registry);
  authorize(me, "settings.manage", registry);
  const [row] = await tx
    .select()
    .from(referenceItem)
    .where(eq(referenceItem.id, id))
    .for("update");
  if (!row) throw notFound("Item not found.");
  if (row.archivedAt && !opts.allowArchived) {
    throw conflict("This item is archived. Restore it first.");
  }
  if (row.version !== expectedVersion) {
    throw conflict(
      "This item was changed by someone else. Reload and try again.",
    );
  }
  return row;
}

export async function updateReferenceItem(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, "settings.manage", registry);
  const data = parseInput(updateReferenceItemSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const row = await lockItem(
        tx,
        actor,
        data.id,
        data.expectedVersion,
        registry,
      );
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const k of ["label", "description", "sortOrder"] as const) {
        if (data[k] !== row[k]) {
          before[k] = row[k];
          after[k] = data[k];
        }
      }
      if (Object.keys(after).length === 0) {
        return { changed: false, version: row.version };
      }
      if ("label" in after) {
        const [dup] = await tx
          .select({ id: referenceItem.id })
          .from(referenceItem)
          .where(
            and(
              eq(referenceItem.category, row.category),
              sql`lower(${referenceItem.label}) = lower(${data.label})`,
              sql`${referenceItem.id} <> ${row.id}`,
            ),
          )
          .limit(1);
        if (dup) {
          throw conflict(
            "An item with this name already exists in this list (it may be archived).",
            { field: "label" },
          );
        }
      }
      const version = row.version + 1;
      await tx
        .update(referenceItem)
        .set({
          label: data.label,
          description: data.description,
          sortOrder: data.sortOrder,
          version,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        })
        .where(eq(referenceItem.id, row.id));
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "reference_item.updated",
        entityType: "reference_item",
        entityId: row.id,
        before: { category: row.category, ...before },
        after: { category: row.category, ...after },
        context: auditContext(actor),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrow(e);
  }
}

/**
 * Inactive items stay on records that already use them, but cannot be
 * chosen for new or changed records.
 */
export async function setReferenceItemActive(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "settings.manage", registry);
  const data = parseInput(setReferenceItemActiveSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const row = await lockItem(
        tx,
        actor,
        data.id,
        data.expectedVersion,
        registry,
      );
      if (row.isActive === data.active) {
        throw conflict(
          data.active
            ? "This item is already active."
            : "This item is already inactive.",
        );
      }
      const version = row.version + 1;
      await tx
        .update(referenceItem)
        .set({
          isActive: data.active,
          version,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        })
        .where(eq(referenceItem.id, row.id));
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: data.active
          ? "reference_item.activated"
          : "reference_item.deactivated",
        entityType: "reference_item",
        entityId: row.id,
        before: { isActive: row.isActive },
        after: {
          isActive: data.active,
          category: row.category,
          label: row.label,
        },
        context: auditContext(actor),
      });
      return { version };
    });
  } catch (e) {
    rethrow(e);
  }
}

/** Hides the item everywhere except on records that already use it. */
export async function archiveReferenceItem(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "settings.manage", registry);
  const data = parseInput(referenceItemRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const row = await lockItem(
        tx,
        actor,
        data.id,
        data.expectedVersion,
        registry,
      );
      const now = new Date();
      const version = row.version + 1;
      await tx
        .update(referenceItem)
        .set({
          isActive: false,
          archivedAt: now,
          archivedBy: actor.userId,
          version,
          updatedBy: actor.userId,
          updatedAt: now,
        })
        .where(eq(referenceItem.id, row.id));
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "reference_item.archived",
        entityType: "reference_item",
        entityId: row.id,
        before: { isActive: row.isActive },
        after: { isActive: false, category: row.category, label: row.label },
        context: auditContext(actor),
      });
      return { version };
    });
  } catch (e) {
    rethrow(e);
  }
}

/** Restores an archived item as inactive; activate it separately. */
export async function restoreReferenceItem(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "settings.manage", registry);
  const data = parseInput(referenceItemRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const row = await lockItem(
        tx,
        actor,
        data.id,
        data.expectedVersion,
        registry,
        {
          allowArchived: true,
        },
      );
      if (!row.archivedAt) throw conflict("This item is not archived.");
      const version = row.version + 1;
      await tx
        .update(referenceItem)
        .set({
          archivedAt: null,
          archivedBy: null,
          version,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        })
        .where(eq(referenceItem.id, row.id));
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "reference_item.restored",
        entityType: "reference_item",
        entityId: row.id,
        after: { isActive: false, category: row.category, label: row.label },
        context: auditContext(actor),
      });
      return { version };
    });
  } catch (e) {
    rethrow(e);
  }
}

export type { ReferenceCategory };
