// Builds the plain permission snapshot sent to client components. It only
// drives what the UI shows; every operation is authorized again on the server.
import "server-only";
import { appRegistry, type Registry } from "@/server/core/registry";
import type { Scope } from "@/server/core/registry/types";
import type { Actor } from "./actor";
import { grantOf } from "./authorize";
import { canField } from "./fields";

export interface ClientPermissions {
  userId: string;
  roleName: string | null;
  isSuperAdmin: boolean;
  /** Effective allowed keys → scope (null for unscoped and field keys). */
  allowed: Record<string, Scope | null>;
}

export function buildClientPermissions(
  actor: Actor,
  registry: Registry = appRegistry,
): ClientPermissions {
  const allowed: Record<string, Scope | null> = {};
  for (const key of registry.allKeys()) {
    const parsed = registry.parseKey(key)!;
    if (parsed.kind === "action") {
      const g = grantOf(actor, key, registry);
      if (g) allowed[key] = g.scope;
    } else if (
      canField(actor, parsed.module.key, parsed.field, parsed.level, registry)
    ) {
      allowed[key] = null;
    }
  }
  return {
    userId: actor.userId,
    roleName: actor.role?.name ?? null,
    isSuperAdmin: actor.isSuperAdmin,
    allowed,
  };
}
