// The central permission decision. Every Server Action, page, REST handler
// and MCP tool goes through authorize()/can(). Fails closed: anything that
// cannot positively confirm a valid grant is denied.
import "server-only";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  type Scope,
  actionKey,
  scopeAtLeast,
  widestScope,
} from "@/server/core/registry/types";
import type { Actor } from "./actor";
import { AppError, unauthenticated } from "./errors";

export interface Grant {
  key: string;
  moduleKey: string;
  action: string;
  /** Record scope for scoped actions; null for unscoped actions. */
  scope: Scope | null;
}

type Decision = { ok: true; grant: Grant } | { ok: false; error: AppError };

function deny(code: AppError["code"], message: string, key: string): Decision {
  return { ok: false, error: new AppError(code, message, { permission: key }) };
}

function decide(
  actor: Actor | null,
  key: string,
  registry: Registry,
  depth = 0,
): Decision {
  // 1. Authenticated?
  if (!actor) return { ok: false, error: unauthenticated() };
  // 2-3. Active employee with an active, non-archived role?
  if (!actor.hasAccess) {
    return deny("NO_ACCESS", "Your account has no active staff access.", key);
  }
  // 4. Registered action key?
  const parsed = registry.parseKey(key);
  if (!parsed || parsed.kind !== "action") {
    if (process.env.NODE_ENV !== "production") {
      console.error(`[authz] Unregistered permission key checked: ${key}`);
    }
    return deny(
      "UNKNOWN_PERMISSION",
      "You do not have permission to do that.",
      key,
    );
  }
  const { module, action, def } = parsed;
  // 5. Module (and its dependencies) enabled? Applies to Super Admin too.
  if (!actor.enabledModules.has(module.key)) {
    return deny(
      "MODULE_DISABLED",
      `The ${module.label} module is disabled.`,
      key,
    );
  }
  // 6. Super Admin: every action at its widest scope.
  if (actor.isSuperAdmin) {
    return {
      ok: true,
      grant: {
        key,
        moduleKey: module.key,
        action,
        scope: def.scopes ? widestScope(def.scopes) : null,
      },
    };
  }
  // 7. A stored grant whose scope the registry still allows.
  if (!actor.grants.has(key)) {
    return deny("FORBIDDEN", "You do not have permission to do that.", key);
  }
  const stored = actor.grants.get(key) ?? null;
  if (def.scopes) {
    if (stored === null || !def.scopes.includes(stored)) {
      return deny("FORBIDDEN", "You do not have permission to do that.", key);
    }
  } else if (stored !== null) {
    return deny("FORBIDDEN", "You do not have permission to do that.", key);
  }
  // 8. Prerequisite actions, at a scope at least as wide.
  if (depth < 10) {
    for (const req of def.requires ?? []) {
      const pre = decide(
        actor,
        actionKey(module.key, req),
        registry,
        depth + 1,
      );
      if (!pre.ok) {
        return deny(
          "MISSING_PREREQUISITE",
          "You do not have permission to do that.",
          key,
        );
      }
      if (stored && pre.grant.scope && !scopeAtLeast(pre.grant.scope, stored)) {
        return deny(
          "MISSING_PREREQUISITE",
          "You do not have permission to do that.",
          key,
        );
      }
    }
  }
  return {
    ok: true,
    grant: { key, moduleKey: module.key, action, scope: stored },
  };
}

/** Returns the grant or throws AppError (401/403). */
export function authorize(
  actor: Actor | null,
  key: string,
  registry: Registry = appRegistry,
): Grant {
  const d = decide(actor, key, registry);
  if (!d.ok) throw d.error;
  return d.grant;
}

export function can(
  actor: Actor | null,
  key: string,
  registry: Registry = appRegistry,
): boolean {
  return decide(actor, key, registry).ok;
}

/** The grant, or null when denied. */
export function grantOf(
  actor: Actor | null,
  key: string,
  registry: Registry = appRegistry,
): Grant | null {
  const d = decide(actor, key, registry);
  return d.ok ? d.grant : null;
}
