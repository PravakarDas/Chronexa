// Read helpers for other modules' forms and services. No authorization here:
// callers authorise their own action first (for example clients.create).
// Reference data holds no sensitive values, so an authorised form may show
// every active option without settings permissions.
import "server-only";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { conflict } from "@/server/core/authz/errors";
import type { ReferenceCategory } from "./categories";
import { country, referenceItem } from "./schema";

export interface Option {
  value: string;
  label: string;
  /** False for inactive or archived options (shown only when already in use). */
  active: boolean;
}

/** Active countries, by name. */
export async function activeCountryOptions(tx: DbExecutor): Promise<Option[]> {
  const rows = await tx
    .select({ code: country.code, name: country.name })
    .from(country)
    .where(eq(country.isActive, true))
    .orderBy(asc(country.name));
  return rows.map((r) => ({ value: r.code, label: r.name, active: true }));
}

/** Every country (for list filters, where existing records may use inactive ones). */
export async function allCountryOptions(tx: DbExecutor): Promise<Option[]> {
  const rows = await tx
    .select({
      code: country.code,
      name: country.name,
      isActive: country.isActive,
    })
    .from(country)
    .orderBy(asc(country.name));
  return rows.map((r) => ({
    value: r.code,
    label: r.name,
    active: r.isActive,
  }));
}

/** Items of one category: active only, or also inactive (never archived). */
export async function referenceOptions(
  tx: DbExecutor,
  category: ReferenceCategory,
  opts: { includeInactive?: boolean } = {},
): Promise<Option[]> {
  const rows = await tx
    .select({
      id: referenceItem.id,
      label: referenceItem.label,
      isActive: referenceItem.isActive,
    })
    .from(referenceItem)
    .where(
      and(
        eq(referenceItem.category, category),
        isNull(referenceItem.archivedAt),
        opts.includeInactive ? undefined : eq(referenceItem.isActive, true),
      ),
    )
    .orderBy(
      asc(referenceItem.sortOrder),
      asc(sql`lower(${referenceItem.label})`),
    );
  return rows.map((r) => ({ value: r.id, label: r.label, active: r.isActive }));
}

/**
 * A country may be newly chosen only while active. Locks the row (FOR SHARE)
 * so a concurrent deactivation waits for this transaction.
 */
export async function assertSelectableCountry(
  tx: DbExecutor,
  code: string,
): Promise<void> {
  const [row] = await tx
    .select({ isActive: country.isActive })
    .from(country)
    .where(eq(country.code, code))
    .for("share");
  if (!row || !row.isActive) {
    throw conflict("Choose an active country from the list.", {
      field: "countryCode",
    });
  }
}

/**
 * An item may be newly chosen only while active, not archived and of the
 * expected category. Locks the row (FOR SHARE).
 */
export async function assertSelectableReferenceItem(
  tx: DbExecutor,
  category: ReferenceCategory,
  id: string,
  field: string,
): Promise<void> {
  const [row] = await tx
    .select({
      category: referenceItem.category,
      isActive: referenceItem.isActive,
      archivedAt: referenceItem.archivedAt,
    })
    .from(referenceItem)
    .where(eq(referenceItem.id, id))
    .for("share");
  if (!row || row.category !== category || !row.isActive || row.archivedAt) {
    throw conflict("Choose an active option from the list.", { field });
  }
}
