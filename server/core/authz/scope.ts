// Turns a grant's scope into a SQL condition using the module's own
// definitions of "own" and "assigned". All > Assigned > Own:
//   own      → own(actor)
//   assigned → own(actor) OR assigned(actor)
//   all      → no condition
import "server-only";
import { type SQL, or, sql } from "drizzle-orm";
import { appRegistry, type Registry } from "@/server/core/registry";
import type { Actor } from "./actor";
import { type Grant, grantOf } from "./authorize";

export function scopeWhere(
  actor: Actor,
  grant: Grant,
  registry: Registry = appRegistry,
): SQL | undefined {
  if (grant.scope === null || grant.scope === "all") return undefined;
  const builders = registry.getModule(grant.moduleKey)?.scope;
  const subject = {
    userId: actor.userId,
    grantScope: (key: string) => grantOf(actor, key, registry)?.scope ?? null,
  };
  if (grant.scope === "own") {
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
