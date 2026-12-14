// Sensitive field groups: None / Read / Edit, where Edit includes Read.
// Hidden fields are removed from results, and writes, sorting, filtering,
// searching or totals on unreadable fields are rejected.
import "server-only";
import { appRegistry, type Registry } from "@/server/core/registry";
import { type FieldLevel, fieldKey } from "@/server/core/registry/types";
import type { Actor } from "./actor";
import { AppError } from "./errors";

export function canField(
  actor: Actor | null,
  moduleKey: string,
  field: string,
  level: FieldLevel,
  registry: Registry = appRegistry,
): boolean {
  if (!actor?.hasAccess) return false;
  const m = registry.getModule(moduleKey);
  if (!m?.fields || !Object.hasOwn(m.fields, field)) return false;
  if (!actor.enabledModules.has(moduleKey)) return false;
  if (actor.isSuperAdmin) return true;
  const holds = (lvl: FieldLevel) => {
    const k = fieldKey(moduleKey, field, lvl);
    return actor.grants.has(k) && actor.grants.get(k) === null;
  };
  return holds("edit") || (level === "read" && holds("read"));
}

/** Map of record property → owning field group, for one module. */
function propertyGroups(
  moduleKey: string,
  registry: Registry,
): Map<string, string> {
  const map = new Map<string, string>();
  const m = registry.getModule(moduleKey);
  for (const [group, def] of Object.entries(m?.fields ?? {})) {
    for (const p of def.properties) map.set(p, group);
  }
  return map;
}

/** Returns a copy without properties of groups the actor cannot read. */
export function maskFields<T extends Record<string, unknown>>(
  actor: Actor,
  moduleKey: string,
  record: T,
  registry: Registry = appRegistry,
): Partial<T> {
  const groups = propertyGroups(moduleKey, registry);
  const out: Partial<T> = {};
  const readable = new Map<string, boolean>();
  for (const [prop, value] of Object.entries(record)) {
    const group = groups.get(prop);
    if (group !== undefined) {
      if (!readable.has(group)) {
        readable.set(
          group,
          canField(actor, moduleKey, group, "read", registry),
        );
      }
      if (!readable.get(group)) continue;
    }
    (out as Record<string, unknown>)[prop] = value;
  }
  return out;
}

export function maskMany<T extends Record<string, unknown>>(
  actor: Actor,
  moduleKey: string,
  records: readonly T[],
  registry: Registry = appRegistry,
): Partial<T>[] {
  return records.map((r) => maskFields(actor, moduleKey, r, registry));
}

function assertFieldLevel(
  actor: Actor,
  moduleKey: string,
  properties: Iterable<string>,
  level: FieldLevel,
  registry: Registry,
): void {
  const groups = propertyGroups(moduleKey, registry);
  for (const prop of properties) {
    const group = groups.get(prop);
    if (
      group !== undefined &&
      !canField(actor, moduleKey, group, level, registry)
    ) {
      throw new AppError(
        "FIELD_FORBIDDEN",
        level === "edit"
          ? "You do not have permission to change one or more of these fields."
          : "You do not have permission to use one or more of these fields.",
        { field: `${moduleKey}.${group}` },
      );
    }
  }
}

/** Rejects writes that touch fields the actor cannot edit. */
export function assertWritableFields(
  actor: Actor,
  moduleKey: string,
  input: Record<string, unknown>,
  registry: Registry = appRegistry,
): void {
  assertFieldLevel(actor, moduleKey, Object.keys(input), "edit", registry);
}

/** Rejects sorting, filtering, searching or totals on unreadable fields. */
export function assertQueryableFields(
  actor: Actor,
  moduleKey: string,
  properties: Iterable<string>,
  registry: Registry = appRegistry,
): void {
  assertFieldLevel(actor, moduleKey, properties, "read", registry);
}
