// Company-wide module switches. Core modules cannot be disabled.
import "server-only";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { AppError, forbidden, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { resolveEnabledModules } from "@/server/core/registry/registry";
import {
  auditContext,
  parseInput,
  translateDbError,
} from "@/server/core/service-utils";
import { revokeEveryone } from "../portal/public-api";
import { moduleSetting } from "./schema";
import { setModuleEnabledSchema } from "./validation";

export interface ModuleRow {
  key: string;
  label: string;
  description: string;
  core: boolean;
  dependsOn: string[];
  /** Explicit setting, or null when the default applies. */
  setting: boolean | null;
  defaultEnabled: boolean;
  /** After core rules and dependencies. */
  effectiveEnabled: boolean;
  /** Modules that would stop working if this one were disabled. */
  dependents: string[];
}

async function currentSettings(): Promise<Map<string, boolean>> {
  const rows = await db.select().from(moduleSetting);
  return new Map(rows.map((r) => [r.moduleKey, r.enabled]));
}

function dependentsOf(registry: Registry, key: string): string[] {
  const out = new Set<string>();
  const visit = (k: string) => {
    for (const m of registry.modules.values()) {
      if ((m.dependsOn ?? []).includes(k) && !out.has(m.key)) {
        out.add(m.key);
        visit(m.key);
      }
    }
  };
  visit(key);
  return [...out];
}

export async function listModules(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<ModuleRow[]> {
  authorize(actor, "modules.view", registry);
  const settings = await currentSettings();
  const enabled = resolveEnabledModules(registry, settings);
  return [...registry.modules.values()].map((m) => ({
    key: m.key,
    label: m.label,
    description: m.description,
    core: m.core,
    dependsOn: [...(m.dependsOn ?? [])],
    setting: settings.has(m.key) ? settings.get(m.key)! : null,
    defaultEnabled: m.defaultEnabled,
    effectiveEnabled: enabled.has(m.key),
    dependents: dependentsOf(registry, m.key),
  }));
}

export async function setModuleEnabled(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; affected: string[] }> {
  authorize(actor, "modules.manage", registry);
  const data = parseInput(setModuleEnabledSchema, input);
  const m = registry.getModule(data.moduleKey);
  if (!m) throw notFound("Module not found.");
  if (m.core && !data.enabled)
    throw forbidden("Core modules cannot be disabled.");
  if (m.core) return { changed: false, affected: [] };

  try {
    return await db.transaction(async (tx) => {
      const rows = await tx.select().from(moduleSetting).for("update");
      const settings = new Map(rows.map((r) => [r.moduleKey, r.enabled]));
      const beforeEnabled = resolveEnabledModules(registry, settings);
      const previous = settings.has(m.key)
        ? settings.get(m.key)!
        : m.defaultEnabled;
      if (previous === data.enabled && settings.has(m.key)) {
        return { changed: false, affected: [] };
      }
      await tx
        .insert(moduleSetting)
        .values({
          moduleKey: m.key,
          enabled: data.enabled,
          updatedBy: actor.userId,
        })
        .onConflictDoUpdate({
          target: moduleSetting.moduleKey,
          set: {
            enabled: data.enabled,
            updatedBy: actor.userId,
            updatedAt: new Date(),
          },
        });
      settings.set(m.key, data.enabled);
      const afterEnabled = resolveEnabledModules(registry, settings);
      const affected = [...registry.modules.keys()].filter(
        (k) => beforeEnabled.has(k) !== afterEnabled.has(k),
      );
      // Also when the portal goes off with a module it depends on.
      const portalEnded =
        affected.includes("portal") && !afterEnabled.has("portal")
          ? await revokeEveryone(tx)
          : {};
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: data.enabled ? "module.enabled" : "module.disabled",
        entityType: "module",
        entityId: m.key,
        before: { enabled: previous },
        after: {
          enabled: data.enabled,
          effectiveChanges: affected,
          ...portalEnded,
        },
        context: auditContext(actor),
      });
      return { changed: previous !== data.enabled, affected };
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    translateDbError(e);
  }
}
