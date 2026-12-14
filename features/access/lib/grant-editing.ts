// Pure client-side helpers for the role editor. They keep the selection
// consistent (prerequisites, edit-includes-read) so users rarely hit server
// validation; the server still validates every save.
import {
  type RegistryView,
  type Scope,
  SCOPE_RANK,
  scopeAtLeast,
} from "@/server/core/registry/types";

export type Grants = Record<string, Scope | null>;
type ActionView = RegistryView["modules"][number]["actions"][number];

function actionIndex(view: RegistryView) {
  const byKey = new Map<string, { moduleKey: string; action: ActionView }>();
  for (const m of view.modules)
    for (const a of m.actions)
      byKey.set(a.key, { moduleKey: m.key, action: a });
  return byKey;
}

function clampScope(scopes: Scope[], wanted: Scope): Scope | null {
  // The narrowest allowed scope that is at least `wanted`.
  const sorted = [...scopes].sort((a, b) => SCOPE_RANK[a] - SCOPE_RANK[b]);
  return sorted.find((s) => scopeAtLeast(s, wanted)) ?? null;
}

/**
 * Sets an action to a value (`false` = not granted; `true` = unscoped grant;
 * a Scope = scoped grant) and repairs dependencies:
 * - granting adds prerequisites, widening them when needed;
 * - removing or narrowing removes or narrows dependents.
 */
export function setAction(
  view: RegistryView,
  grants: Grants,
  key: string,
  value: Scope | boolean,
): Grants {
  const index = actionIndex(view);
  const next: Grants = { ...grants };
  const entry = index.get(key);
  if (!entry) return next;

  if (value === false) {
    delete next[key];
  } else {
    next[key] = value === true ? null : value;
  }

  // Add or widen prerequisites (recursively).
  const ensure = (k: string, atLeast: Scope | null, depth = 0) => {
    if (depth > 10) return;
    const e = index.get(k);
    if (!e) return;
    for (const req of e.action.requires) {
      const reqKey = `${e.moduleKey}.${req}`;
      const reqDef = index.get(reqKey)!.action;
      if (reqDef.scopes) {
        const want = atLeast ?? reqDef.scopes[0];
        const current = next[reqKey];
        if (!current || !scopeAtLeast(current, want)) {
          next[reqKey] =
            clampScope(reqDef.scopes, want) ??
            reqDef.scopes[reqDef.scopes.length - 1];
        }
      } else {
        next[reqKey] = null;
      }
      ensure(reqKey, next[reqKey], depth + 1);
    }
  };
  if (value !== false) ensure(key, next[key]);

  // Remove or narrow dependents (repeat until stable).
  let changed = true;
  let guard = 0;
  while (changed && guard < 20) {
    changed = false;
    guard += 1;
    for (const [k, { moduleKey, action }] of index) {
      if (!(k in next)) continue;
      for (const req of action.requires) {
        const reqKey = `${moduleKey}.${req}`;
        if (!(reqKey in next)) {
          delete next[k];
          changed = true;
          break;
        }
        const mine = next[k];
        const theirs = next[reqKey];
        if (mine && theirs && !scopeAtLeast(theirs, mine)) {
          const narrowed = action.scopes
            ? clampScope(
                action.scopes.filter((s) => scopeAtLeast(theirs, s)),
                "own",
              )
            : null;
          if (narrowed) next[k] = narrowed;
          else delete next[k];
          changed = true;
          break;
        }
      }
    }
  }
  return next;
}

export type FieldLevelValue = "none" | "read" | "edit";

export function fieldLevel(
  grants: Grants,
  readKey: string,
  editKey: string,
): FieldLevelValue {
  if (editKey in grants) return "edit";
  if (readKey in grants) return "read";
  return "none";
}

/** Edit includes read, so only one key is ever stored. */
export function setFieldLevel(
  grants: Grants,
  readKey: string,
  editKey: string,
  level: FieldLevelValue,
): Grants {
  const next: Grants = { ...grants };
  delete next[readKey];
  delete next[editKey];
  if (level === "read") next[readKey] = null;
  if (level === "edit") next[editKey] = null;
  return next;
}

export interface GrantChange {
  added: { key: string; scope: Scope | null }[];
  removed: { key: string; scope: Scope | null }[];
  changed: { key: string; from: Scope | null; to: Scope | null }[];
}

export function diff(before: Grants, after: Grants): GrantChange {
  const out: GrantChange = { added: [], removed: [], changed: [] };
  for (const [k, v] of Object.entries(after)) {
    if (!(k in before)) out.added.push({ key: k, scope: v });
    else if (before[k] !== v)
      out.changed.push({ key: k, from: before[k], to: v });
  }
  for (const [k, v] of Object.entries(before))
    if (!(k in after)) out.removed.push({ key: k, scope: v });
  return out;
}

export function isEmptyChange(c: GrantChange): boolean {
  return !c.added.length && !c.removed.length && !c.changed.length;
}

/** Human label for a permission key using the registry view. */
export function labelFor(view: RegistryView, key: string): string {
  for (const m of view.modules) {
    const a = m.actions.find((x) => x.key === key);
    if (a) return `${m.label}: ${a.label}`;
    const f = m.fields.find((x) => x.readKey === key || x.editKey === key);
    if (f)
      return `${m.label}: ${f.label} (${key.endsWith(".edit") ? "edit" : "read"})`;
  }
  return key;
}
