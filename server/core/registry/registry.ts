// Registry construction and validation. Pure logic (no DB access), so it is
// unit-testable and shared by the app registry and test registries.
import {
  type ModuleDef,
  type ParsedPermissionKey,
  type RegistryView,
  SCOPES,
  actionKey,
  fieldKey,
} from "./types";

const NAME_RE = /^[a-z][a-z0-9_]*$/;

export class RegistryError extends Error {
  constructor(message: string) {
    super(`Invalid module registry: ${message}`);
    this.name = "RegistryError";
  }
}

export interface Registry {
  readonly modules: ReadonlyMap<string, ModuleDef>;
  getModule(key: string): ModuleDef | undefined;
  /** Parses a permission key; null when it is not registered. */
  parseKey(key: string): ParsedPermissionKey | null;
  /** Every registered permission key (actions and field levels). */
  allKeys(): string[];
  /** Module that owns an audit entity type, if any. */
  moduleForEntityType(entityType: string): ModuleDef | undefined;
  toView(): RegistryView;
}

/** Identity helper that gives module files type checking. */
export function defineModule(def: ModuleDef): ModuleDef {
  return def;
}

export function validateModules(defs: readonly ModuleDef[]): void {
  const keys = new Set<string>();
  const entityTypes = new Set<string>();

  for (const m of defs) {
    if (!NAME_RE.test(m.key))
      throw new RegistryError(`bad module key "${m.key}"`);
    if (keys.has(m.key)) throw new RegistryError(`duplicate module "${m.key}"`);
    keys.add(m.key);

    const actionNames = Object.keys(m.actions);
    if (actionNames.length === 0) {
      throw new RegistryError(`module "${m.key}" declares no actions`);
    }

    let needsOwn = false;
    let needsAssigned = false;
    for (const [name, action] of Object.entries(m.actions)) {
      if (!NAME_RE.test(name) || name === "fields") {
        throw new RegistryError(`bad action "${m.key}.${name}"`);
      }
      if (action.scopes) {
        if (action.scopes.length === 0) {
          throw new RegistryError(`"${m.key}.${name}" has an empty scope list`);
        }
        for (const s of action.scopes) {
          if (!SCOPES.includes(s)) {
            throw new RegistryError(
              `"${m.key}.${name}" has unknown scope "${s}"`,
            );
          }
        }
        if (new Set(action.scopes).size !== action.scopes.length) {
          throw new RegistryError(`"${m.key}.${name}" repeats a scope`);
        }
        needsOwn ||= action.scopes.includes("own");
        needsAssigned ||= action.scopes.includes("assigned");
      }
      for (const req of action.requires ?? []) {
        if (!m.actions[req]) {
          throw new RegistryError(
            `"${m.key}.${name}" requires unknown action "${req}"`,
          );
        }
        if (req === name) {
          throw new RegistryError(`"${m.key}.${name}" requires itself`);
        }
      }
    }
    if (needsOwn && !m.scope?.own) {
      throw new RegistryError(
        `module "${m.key}" uses "own" but defines no own scope`,
      );
    }
    if (needsAssigned && !m.scope?.assigned) {
      throw new RegistryError(
        `module "${m.key}" uses "assigned" but defines no assigned scope`,
      );
    }
    assertNoRequireCycle(m);

    const seenProps = new Set<string>();
    for (const [name, field] of Object.entries(m.fields ?? {})) {
      if (!NAME_RE.test(name))
        throw new RegistryError(`bad field group "${m.key}.${name}"`);
      if (field.properties.length === 0) {
        throw new RegistryError(
          `field group "${m.key}.${name}" has no properties`,
        );
      }
      for (const p of field.properties) {
        if (seenProps.has(p)) {
          throw new RegistryError(
            `property "${p}" is in two field groups of "${m.key}"`,
          );
        }
        seenProps.add(p);
      }
    }

    for (const t of m.entityTypes ?? []) {
      if (entityTypes.has(t))
        throw new RegistryError(`entity type "${t}" claimed twice`);
      entityTypes.add(t);
    }
    for (const [t, def] of Object.entries(m.auditRecordScope ?? {})) {
      if (!(m.entityTypes ?? []).includes(t)) {
        throw new RegistryError(
          `audit record scope of "${m.key}" names entity type "${t}" it does not own`,
        );
      }
      if (
        !Object.hasOwn(m.actions, def.action) ||
        !m.actions[def.action].scopes
      ) {
        throw new RegistryError(
          `audit record scope of "${m.key}.${t}" needs a scoped action, not "${def.action}"`,
        );
      }
    }
    for (const t of Object.keys(m.auditRedaction ?? {})) {
      if (!(m.entityTypes ?? []).includes(t)) {
        throw new RegistryError(
          `audit redaction of "${m.key}" names entity type "${t}" it does not own`,
        );
      }
    }
  }

  const byKey = new Map(defs.map((m) => [m.key, m]));
  for (const m of defs) {
    for (const dep of m.dependsOn ?? []) {
      const target = byKey.get(dep);
      if (!target)
        throw new RegistryError(`"${m.key}" depends on unknown "${dep}"`);
      if (m.core && !target.core) {
        throw new RegistryError(
          `core module "${m.key}" depends on non-core "${dep}"`,
        );
      }
    }
  }
  assertNoDependencyCycle(defs);
}

function assertNoRequireCycle(m: ModuleDef): void {
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (name: string) => {
    if (done.has(name)) return;
    if (visiting.has(name)) {
      throw new RegistryError(
        `requires cycle in module "${m.key}" at "${name}"`,
      );
    }
    visiting.add(name);
    for (const r of m.actions[name].requires ?? []) visit(r);
    visiting.delete(name);
    done.add(name);
  };
  Object.keys(m.actions).forEach(visit);
}

function assertNoDependencyCycle(defs: readonly ModuleDef[]): void {
  const byKey = new Map(defs.map((m) => [m.key, m]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (key: string) => {
    if (done.has(key)) return;
    if (visiting.has(key))
      throw new RegistryError(`dependency cycle at "${key}"`);
    visiting.add(key);
    for (const d of byKey.get(key)?.dependsOn ?? []) visit(d);
    visiting.delete(key);
    done.add(key);
  };
  defs.forEach((m) => visit(m.key));
}

export function createRegistry(defs: readonly ModuleDef[]): Registry {
  validateModules(defs);
  const modules = new Map(defs.map((m) => [m.key, m]));
  const entityOwners = new Map<string, ModuleDef>();
  for (const m of defs)
    for (const t of m.entityTypes ?? []) entityOwners.set(t, m);

  const parseKey = (key: string): ParsedPermissionKey | null => {
    if (typeof key !== "string") return null;
    const parts = key.split(".");
    const m = modules.get(parts[0]);
    if (!m) return null;
    if (parts.length === 2) {
      const def = m.actions[parts[1]];
      if (!def || !Object.hasOwn(m.actions, parts[1])) return null;
      return { kind: "action", key, module: m, action: parts[1], def };
    }
    if (parts.length === 4 && parts[1] === "fields") {
      const def = m.fields?.[parts[2]];
      const level = parts[3];
      if (!def || !Object.hasOwn(m.fields ?? {}, parts[2])) return null;
      if (level !== "read" && level !== "edit") return null;
      return { kind: "field", key, module: m, field: parts[2], level, def };
    }
    return null;
  };

  const allKeys = () => {
    const keys: string[] = [];
    for (const m of defs) {
      for (const a of Object.keys(m.actions)) keys.push(actionKey(m.key, a));
      for (const f of Object.keys(m.fields ?? {})) {
        keys.push(fieldKey(m.key, f, "read"), fieldKey(m.key, f, "edit"));
      }
    }
    return keys;
  };

  const toView = (): RegistryView => ({
    modules: defs.map((m) => ({
      key: m.key,
      label: m.label,
      description: m.description,
      core: m.core,
      dependsOn: [...(m.dependsOn ?? [])],
      actions: Object.entries(m.actions).map(([name, a]) => ({
        name,
        key: actionKey(m.key, name),
        label: a.label,
        description: a.description,
        scopes: a.scopes ? [...a.scopes] : null,
        requires: [...(a.requires ?? [])],
      })),
      fields: Object.entries(m.fields ?? {}).map(([name, f]) => ({
        name,
        label: f.label,
        sensitivity: f.sensitivity,
        readKey: fieldKey(m.key, name, "read"),
        editKey: fieldKey(m.key, name, "edit"),
      })),
    })),
  });

  return {
    modules,
    getModule: (key) => modules.get(key),
    parseKey,
    allKeys,
    moduleForEntityType: (t) => entityOwners.get(t),
    toView,
  };
}

/**
 * Effective enabled modules: core modules always; others from settings, else
 * their default; then any module whose dependency is disabled is disabled.
 */
export function resolveEnabledModules(
  registry: Registry,
  settings: ReadonlyMap<string, boolean>,
): Set<string> {
  const enabled = new Set<string>();
  for (const m of registry.modules.values()) {
    if (m.core || (settings.get(m.key) ?? m.defaultEnabled)) enabled.add(m.key);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const key of [...enabled]) {
      const m = registry.getModule(key)!;
      if (!m.core && (m.dependsOn ?? []).some((d) => !enabled.has(d))) {
        enabled.delete(key);
        changed = true;
      }
    }
  }
  return enabled;
}
