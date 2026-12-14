// Validation and diffing of a role's grant set against the registry.
import "server-only";
import { validation } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  type Scope,
  actionKey,
  fieldKey,
  scopeAtLeast,
} from "@/server/core/registry/types";
import type { GrantInput } from "./validation";

export type GrantMap = Map<string, Scope | null>;

/**
 * Validates and normalises grants:
 * - every key must be registered;
 * - scoped actions need an allowed scope, unscoped actions and fields none;
 * - field "edit" replaces "read" (edit includes read);
 * - every prerequisite must be granted at a scope at least as wide.
 */
export function normaliseGrants(
  input: readonly GrantInput[],
  registry: Registry = appRegistry,
): GrantMap {
  const out: GrantMap = new Map();
  const problems: string[] = [];

  for (const { key, scope } of input) {
    const parsed = registry.parseKey(key);
    if (!parsed) {
      problems.push(`Unknown permission "${key}".`);
      continue;
    }
    if (parsed.kind === "field") {
      if (scope !== null) problems.push(`"${key}" does not take a scope.`);
      out.set(key, null);
      continue;
    }
    if (parsed.def.scopes) {
      if (scope === null || !parsed.def.scopes.includes(scope)) {
        problems.push(
          `"${key}" needs one of these scopes: ${parsed.def.scopes.join(", ")}.`,
        );
        continue;
      }
    } else if (scope !== null) {
      problems.push(`"${key}" does not take a scope.`);
      continue;
    }
    out.set(key, scope);
  }

  // Edit includes read: store only the edit level.
  for (const key of [...out.keys()]) {
    const parsed = registry.parseKey(key);
    if (parsed?.kind === "field" && parsed.level === "read") {
      if (out.has(fieldKey(parsed.module.key, parsed.field, "edit")))
        out.delete(key);
    }
  }

  for (const [key, scope] of out) {
    const parsed = registry.parseKey(key);
    if (parsed?.kind !== "action") continue;
    for (const req of parsed.def.requires ?? []) {
      const reqKey = actionKey(parsed.module.key, req);
      if (!out.has(reqKey)) {
        problems.push(`"${key}" requires "${reqKey}".`);
        continue;
      }
      const reqScope = out.get(reqKey) ?? null;
      if (scope && reqScope && !scopeAtLeast(reqScope, scope)) {
        problems.push(
          `"${reqKey}" must be at least "${scope}" because of "${key}".`,
        );
      }
    }
  }

  if (problems.length) {
    throw validation("The permission selection is not valid.", { problems });
  }
  return out;
}

/** Keeps only registered keys (unregistered stored keys grant nothing). */
export function registeredOnly(
  grants: ReadonlyMap<string, Scope | null>,
  registry: Registry = appRegistry,
): GrantMap {
  return new Map([...grants].filter(([k]) => registry.parseKey(k) !== null));
}

export interface GrantDiff {
  added: { key: string; scope: Scope | null }[];
  removed: { key: string; scope: Scope | null }[];
  changed: { key: string; from: Scope | null; to: Scope | null }[];
}

export function diffGrants(
  before: ReadonlyMap<string, Scope | null>,
  after: ReadonlyMap<string, Scope | null>,
): GrantDiff {
  const diff: GrantDiff = { added: [], removed: [], changed: [] };
  for (const [key, scope] of after) {
    if (!before.has(key)) diff.added.push({ key, scope });
    else if ((before.get(key) ?? null) !== scope) {
      diff.changed.push({ key, from: before.get(key) ?? null, to: scope });
    }
  }
  for (const [key, scope] of before) {
    if (!after.has(key)) diff.removed.push({ key, scope });
  }
  return diff;
}

export function isEmptyDiff(d: GrantDiff): boolean {
  return !d.added.length && !d.removed.length && !d.changed.length;
}

export function grantsToObject(
  grants: ReadonlyMap<string, Scope | null>,
): Record<string, Scope | null> {
  return Object.fromEntries([...grants].sort(([a], [b]) => a.localeCompare(b)));
}
