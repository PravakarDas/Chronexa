// Types for the module and permission registry. Pure types and constants:
// safe to import from client components (no server code, no DB access).
import type { SQL } from "drizzle-orm";

export const SCOPES = ["own", "assigned", "all"] as const;
export type Scope = (typeof SCOPES)[number];

/** All > Assigned > Own. A wider scope includes every narrower one. */
export const SCOPE_RANK: Record<Scope, number> = {
  own: 1,
  assigned: 2,
  all: 3,
};

export function isScope(value: unknown): value is Scope {
  return (
    typeof value === "string" && (SCOPES as readonly string[]).includes(value)
  );
}

export function scopeAtLeast(held: Scope, required: Scope): boolean {
  return SCOPE_RANK[held] >= SCOPE_RANK[required];
}

export function widestScope(scopes: readonly Scope[]): Scope {
  return [...scopes].sort((a, b) => SCOPE_RANK[b] - SCOPE_RANK[a])[0];
}

export type FieldLevel = "read" | "edit";
export type FieldSensitivity = "financial" | "internal" | "personal";

export interface ActionDef {
  label: string;
  description?: string;
  /** Record scopes this action supports. Omit for unscoped actions. */
  scopes?: readonly Scope[];
  /** Other actions of the same module that must also be granted. */
  requires?: readonly string[];
}

export interface FieldGroupDef {
  label: string;
  sensitivity: FieldSensitivity;
  /** Record properties belonging to this group (masked when unreadable). */
  properties: readonly string[];
}

/** The minimum an actor exposes to a module's scope builders. */
export interface ScopeSubject {
  userId: string;
  /**
   * The actor's effective scope for another module's scoped action (for
   * example "projects.view"), or null when it is not granted, unknown, its
   * module is disabled or a prerequisite is missing. Resolved by authorize()
   * without evaluating any scope builder, so a builder that asks for
   * another module's grant cannot recurse.
   */
  grantScope: (permissionKey: string) => Scope | null;
}

/**
 * Each module defines what "own" and "assigned" mean for its records. The
 * engine composes them: own → own; assigned → own OR assigned; all → none.
 *
 * `base`, when defined, is ANDed with the result at every scope, All
 * included. It is for records that live inside another module's records
 * and may never be visible outside that module's scope (tasks inside
 * projects: base = the actor's projects.view scope, read through
 * `grantScope`). It returns undefined for "no limit" and must fail closed
 * (SQL false) when the other grant is missing.
 */
export interface ScopeBuilders {
  own?: (subject: ScopeSubject) => SQL;
  assigned?: (subject: ScopeSubject) => SQL;
  base?: (subject: ScopeSubject) => SQL | undefined;
}

/**
 * Limits audit entries of one entity type to records the viewer can see.
 * `action` is a scoped action of the same module (normally "view"); the
 * audit service shows an entry only when the viewer holds that action and
 * the entry's entity id is in `recordIds(scopeCondition)`, a subquery that
 * returns the ids (as text) of the records matching the scope condition.
 */
export interface AuditRecordScope {
  action: string;
  /**
   * `subject` is the viewer, for record types whose visibility is not the
   * action's own record scope (milestones: any tasks.view scope inside the
   * viewer's visible projects).
   */
  recordIds: (scopeCondition: SQL | undefined, subject: ScopeSubject) => SQL;
}

/**
 * Read-time redaction of stored audit payloads of one entity type, applied
 * to every reader (global audit list, CSV export, module activity tabs).
 * It also covers entries written before a privacy rule existed; stored
 * entries are never changed (the audit log is append-only).
 * - `omit`: top-level properties never returned (for example link URLs).
 * - `references`: top-level properties holding the id of another entity
 *   type's record (for example `clientId` → "client"). Returned only when the
 *   reader can see that record through the referenced type's
 *   `auditRecordScope`; otherwise removed (fails closed when the type has no
 *   record scope).
 */
export interface AuditRedaction {
  omit?: readonly string[];
  references?: Readonly<Record<string, string>>;
}

export interface ModuleDef {
  key: string;
  label: string;
  description: string;
  /** Core modules cannot be disabled. */
  core: boolean;
  /** Used when no module_setting row exists. */
  defaultEnabled: boolean;
  dependsOn?: readonly string[];
  actions: Readonly<Record<string, ActionDef>>;
  fields?: Readonly<Record<string, FieldGroupDef>>;
  scope?: ScopeBuilders;
  /** Audit entity types owned by this module (for audit field masking). */
  entityTypes?: readonly string[];
  /**
   * Record scope for audit entries of these entity types (keys must be in
   * `entityTypes`). Without it, audit.view alone decides what is visible.
   */
  auditRecordScope?: Readonly<Record<string, AuditRecordScope>>;
  /** Read-time redaction of audit payloads (keys must be in `entityTypes`). */
  auditRedaction?: Readonly<Record<string, AuditRedaction>>;
}

export type ParsedPermissionKey =
  | {
      kind: "action";
      key: string;
      module: ModuleDef;
      action: string;
      def: ActionDef;
    }
  | {
      kind: "field";
      key: string;
      module: ModuleDef;
      field: string;
      level: FieldLevel;
      def: FieldGroupDef;
    };

export function actionKey(moduleKey: string, action: string): string {
  return `${moduleKey}.${action}`;
}

export function fieldKey(
  moduleKey: string,
  field: string,
  level: FieldLevel,
): string {
  return `${moduleKey}.fields.${field}.${level}`;
}

/**
 * Plain-data view of the registry for client components (role editor,
 * sidebar). Contains no functions.
 */
export interface RegistryView {
  modules: {
    key: string;
    label: string;
    description: string;
    core: boolean;
    dependsOn: string[];
    actions: {
      name: string;
      key: string;
      label: string;
      description?: string;
      scopes: Scope[] | null;
      requires: string[];
    }[];
    fields: {
      name: string;
      label: string;
      sensitivity: FieldSensitivity;
      readKey: string;
      editKey: string;
    }[];
  }[];
}
