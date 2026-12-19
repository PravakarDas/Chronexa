// Shared setup for project tests. Synthetic data only.
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { changeProjectStatus } from "@/server/modules/projects/lifecycle-service";
import { createProject } from "@/server/modules/projects/project-service";
import { project, projectStatus } from "@/server/modules/projects/schema";
import { createReferenceItem } from "@/server/modules/reference-data/service";
import {
  FULL_CLIENT_GRANTS,
  employeeWith,
  makeClient,
} from "../../clients/tests/helpers";

export { employeeWith, makeClient };

type Grants = ReadonlyArray<readonly [string, Scope | null]>;

/** Every project action at All scope, without field groups or statuses admin. */
export const PROJECT_ACTIONS: Grants = [
  ["projects.view", "all"],
  ["projects.view_activity", "all"],
  ["projects.create", null],
  ["projects.update", null],
  ["projects.manage_assignments", null],
  ["projects.change_status", null],
  ["projects.cancel", null],
  ["projects.reopen", null],
  ["projects.archive", null],
  ["projects.restore", null],
  ["projects.manage_visibility", null],
  ["projects.manage_links", null],
  ["projects.duplicate", null],
];

export const PROJECT_FIELDS_EDIT: Grants = [
  ["projects.fields.internal_notes.edit", null],
  ["projects.fields.pricing.edit", null],
];

/** Every client action at All (create clients, see every client). */
export const CLIENTS_ALL: Grants = FULL_CLIENT_GRANTS;

/** Everything: project actions and fields at All, clients at All. */
export const FULL: Grants = [
  ...PROJECT_ACTIONS,
  ...PROJECT_FIELDS_EDIT,
  ...CLIENTS_ALL,
];

export function withProjectScope(grants: Grants, scope: Scope): Grants {
  return grants.map(
    ([k, s]) =>
      [k, k.startsWith("projects.") && s !== null ? scope : s] as const,
  );
}

let projectCounter = 0;

/** Creates a client (as `actor`) and a project for it. */
export async function makeProject(
  actor: Actor,
  over: Record<string, unknown> = {},
): Promise<{ projectId: string; code: string; clientId: string }> {
  projectCounter += 1;
  const clientId =
    (over.clientId as string | undefined) ?? (await makeClient(actor)).clientId;
  const r = await createProject(actor, {
    name: `Synthetic Project ${projectCounter}`,
    ...over,
    clientId,
  });
  return { ...r, clientId };
}

export async function projectRow(id: string) {
  const [r] = await db.select().from(project).where(eq(project.id, id));
  return r;
}

export async function statusByLabel(label: string) {
  const [r] = await db
    .select()
    .from(projectStatus)
    .where(eq(projectStatus.label, label));
  if (!r) throw new Error(`No status ${label}`);
  return r;
}

export async function projectAudit(id: string) {
  return db
    .select({
      action: auditLog.action,
      before: auditLog.before,
      after: auditLog.after,
    })
    .from(auditLog)
    .where(and(eq(auditLog.entityType, "project"), eq(auditLog.entityId, id)))
    .orderBy(asc(auditLog.occurredAt));
}

export async function makeZohoApp(actor: Actor, label = "Synthetic CRM") {
  return (
    await createReferenceItem(actor, { category: "zoho_application", label })
  ).id;
}

/** Moves a project to a status by label (via the service). */
export async function moveTo(
  actor: Actor,
  projectId: string,
  label: string,
  extra: Record<string, unknown> = {},
): Promise<number> {
  const p = await projectRow(projectId);
  const s = await statusByLabel(label);
  return (
    await changeProjectStatus(actor, {
      projectId,
      expectedVersion: p.version,
      statusId: s.id,
      ...extra,
    })
  ).version;
}

/** JSON of anything, for "does not contain" checks. */
export function blob(v: unknown): string {
  return JSON.stringify(v);
}
