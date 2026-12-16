// Turns a grant's scope into a SQL condition using the module's own
// definitions of "own" and "assigned". All > Assigned > Own:
//   own      → own(actor)
//   assigned → own(actor) OR assigned(actor)
//   all      → no condition
// A module's optional `base` builder is ANDed with the result at every
// scope, All included (tasks: the actor's projects.view scope).
import "server-only";
import { type SQL, and, or, sql } from "drizzle-orm";
import { appRegistry, type Registry } from "@/server/core/registry";
import type { ScopeBuilders, ScopeSubject } from "@/server/core/registry/types";
import type { Actor } from "./actor";
import { type Grant, grantOf } from "./authorize";

/**
 * What scope builders see of the actor. grantScope resolves another
 * permission's scope without evaluating any scope builder (no recursion).
 */
export function scopeSubject(
  actor: Actor,
  registry: Registry = appRegistry,
): ScopeSubject {
  return {
    userId: actor.userId,
    grantScope: (key: string) => grantOf(actor, key, registry)?.scope ?? null,
  };
}

/** The own/assigned/all part, without the module's base condition. */
function recordScope(
  subject: ScopeSubject,
  scope: "own" | "assigned" | "all",
  builders: ScopeBuilders | undefined,
): SQL | undefined {
  if (scope === "all") return undefined;
  if (scope === "own") {
    return builders?.own ? builders.own(subject) : sql`false`;
  }
  // "assigned" includes "own".
  const parts = [
    builders?.own?.(subject),
    builders?.assigned?.(subject),
  ].filter((p): p is SQL => p !== undefined);
  if (parts.length === 0) return sql`false`;
  return parts.length === 1 ? parts[0] : or(...parts);
}

export function scopeWhere(
  actor: Actor,
  grant: Grant,
  registry: Registry = appRegistry,
): SQL | undefined {
  if (grant.scope === null) return undefined;
  const builders = registry.getModule(grant.moduleKey)?.scope;
  const subject = scopeSubject(actor, registry);
  const record = recordScope(subject, grant.scope, builders);
  const base = builders?.base?.(subject);
  if (base === undefined) return record;
  return record === undefined ? base : and(base, record);
}
