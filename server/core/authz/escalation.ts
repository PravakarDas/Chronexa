// "No one grants more than they hold." Used by role editing and role
// assignment. Compares raw grants; Super Admin holds everything.
import "server-only";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  type Scope,
  SCOPE_RANK,
  scopeAtLeast,
} from "@/server/core/registry/types";
import type { Actor } from "./actor";

/** Does the actor hold `key` at least at `scope`? */
export function actorHolds(
  actor: Actor,
  key: string,
  scope: Scope | null,
  registry: Registry = appRegistry,
): boolean {
  if (!actor.hasAccess) return false;
  if (actor.isSuperAdmin) return registry.parseKey(key) !== null;
  const parsed = registry.parseKey(key);
  if (!parsed) return false;

  if (parsed.kind === "field") {
    const editKey = `${parsed.module.key}.fields.${parsed.field}.edit`;
    if (actor.grants.has(editKey) && actor.grants.get(editKey) === null)
      return true;
    return (
      parsed.level === "read" &&
      actor.grants.has(key) &&
      actor.grants.get(key) === null
    );
  }

  if (!actor.grants.has(key)) return false;
  const held = actor.grants.get(key) ?? null;
  if (!parsed.def.scopes) return held === null && scope === null;
  if (held === null || !parsed.def.scopes.includes(held)) return false;
  return scope !== null && scopeAtLeast(held, scope);
}

/** Keys (with scopes) from `grants` that the actor does not hold. */
export function grantsBeyondActor(
  actor: Actor,
  grants: ReadonlyMap<string, Scope | null>,
  registry: Registry = appRegistry,
): string[] {
  const beyond: string[] = [];
  for (const [key, scope] of grants) {
    if (!actorHolds(actor, key, scope, registry)) beyond.push(key);
  }
  return beyond;
}

/**
 * Keys whose module is not currently enabled. A permission of a disabled
 * module cannot be newly granted or widened; grants a role already holds are
 * kept, so disabling a module does not lock every role that uses it.
 */
export function grantsInDisabledModules(
  actor: Actor,
  keys: Iterable<string>,
  registry: Registry = appRegistry,
): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const parsed = registry.parseKey(key);
    if (!parsed || !actor.enabledModules.has(parsed.module.key)) out.push(key);
  }
  return out;
}

/**
 * For the role editor: the widest scope (or true for unscoped/field keys)
 * the actor may grant for every registered key of an enabled module.
 */
export function grantableKeys(
  actor: Actor,
  registry: Registry = appRegistry,
): Record<string, Scope | true> {
  const out: Record<string, Scope | true> = {};
  for (const key of registry.allKeys()) {
    const parsed = registry.parseKey(key)!;
    if (!actor.enabledModules.has(parsed.module.key)) continue;
    if (parsed.kind === "action" && parsed.def.scopes) {
      const best = [...parsed.def.scopes]
        .sort((a, b) => SCOPE_RANK[b] - SCOPE_RANK[a])
        .find((s) => actorHolds(actor, key, s, registry));
      if (best) out[key] = best;
    } else if (actorHolds(actor, key, null, registry)) {
      out[key] = true;
    }
  }
  return out;
}
