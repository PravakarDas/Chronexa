// Database access shared by the project services. No authorization here
// except the record scope, which every lookup of a project applies; services
// authorise the action first.
//
// Lock order (every project mutation, and the database triggers):
//   1. lockActor()       – the actor's employee and role rows, module switches
//   2. client  FOR SHARE – a concurrent client deactivation / archive waits
//   3. project FOR UPDATE
//   4. status / employee / reference rows FOR SHARE (in that order)
// Client lifecycle changes take the client row lock (step 2, exclusively)
// and never lock projects, so the two directions cannot deadlock.
import "server-only";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { user } from "@/db/schema";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { type Grant, authorize, grantOf } from "@/server/core/authz/authorize";
import { AppError, conflict, notFound } from "@/server/core/authz/errors";
import { scopeWhere } from "@/server/core/authz/scope";
import type { Registry } from "@/server/core/registry";
import { translateDbError } from "@/server/core/service-utils";
import { employee, role } from "../access/schema";
import { client } from "../clients/schema";
import { project, projectStatus } from "./schema";

export const projectColumns = {
  id: project.id,
  code: project.code,
  name: project.name,
  clientId: project.clientId,
  ownerUserId: project.ownerUserId,
  statusId: project.statusId,
  statusCategory: project.statusCategory,
  priority: project.priority,
  description: project.description,
  clientNotes: project.clientNotes,
  internalNotes: project.internalNotes,
  marketplaceId: project.marketplaceId,
  plannedStartDate: project.plannedStartDate,
  deadline: project.deadline,
  actualCompletionDate: project.actualCompletionDate,
  completedAt: project.completedAt,
  cancelledAt: project.cancelledAt,
  cancellationReason: project.cancellationReason,
  archivedAt: project.archivedAt,
  visibility: project.visibility,
  version: project.version,
  createdBy: project.createdBy,
  createdAt: project.createdAt,
  updatedAt: project.updatedAt,
};

/** One project inside the grant's scope; optionally locked FOR UPDATE. */
export async function findProjectInScope(
  tx: DbExecutor,
  actor: Actor,
  grant: Grant,
  projectId: string,
  registry: Registry,
  lock = false,
) {
  const q = tx
    .select(projectColumns)
    .from(project)
    .where(and(eq(project.id, projectId), scopeWhere(actor, grant, registry)))
    .limit(1);
  const rows = lock ? await q.for("update") : await q;
  return rows[0];
}

export type ProjectRecord = NonNullable<
  Awaited<ReturnType<typeof findProjectInScope>>
>;

export interface ClientState {
  id: string;
  status: "active" | "inactive";
  archivedAt: Date | null;
}

/** Locks the client row FOR SHARE (step 2 of the lock order). */
export async function lockClientShared(
  tx: DbExecutor,
  clientId: string,
): Promise<ClientState | undefined> {
  const [row] = await tx
    .select({
      id: client.id,
      status: client.status,
      archivedAt: client.archivedAt,
    })
    .from(client)
    .where(eq(client.id, clientId))
    .for("share");
  return row;
}

export const ARCHIVED_CLIENT_MESSAGE =
  "This project's client is archived, so the project is read-only. Restore the client first.";
export const ARCHIVED_PROJECT_MESSAGE =
  "This project is archived and read-only. Restore it first.";
export const STALE_MESSAGE =
  "This project was changed by someone else. Reload and try again.";

/**
 * Shared start of every project mutation: re-reads the actor under lock,
 * checks the action and projects.view, finds the project inside the
 * actor's scope, locks its client (FOR SHARE) and then the project (FOR
 * UPDATE), and applies the archived and version checks. Out-of-scope and
 * missing projects are both NOT_FOUND.
 */
export async function lockProjectForChange(
  tx: DbExecutor,
  actor: Actor,
  keys: readonly string[],
  projectId: string,
  registry: Registry,
  opts: { expectedVersion?: number; allowArchived?: boolean } = {},
): Promise<{
  me: Actor;
  viewGrant: Grant;
  target: ProjectRecord;
  clientState: ClientState;
}> {
  const me = await lockActor(tx, actor, registry);
  for (const k of keys) authorize(me, k, registry);
  const viewGrant = authorize(me, "projects.view", registry);
  const seen = await findProjectInScope(tx, me, viewGrant, projectId, registry);
  if (!seen) throw notFound("Project not found.");
  const clientState = await lockClientShared(tx, seen.clientId);
  if (!clientState) throw notFound("Project not found.");
  // Re-read under the row lock, still inside the scope (an assignment may
  // have been removed while we waited).
  const target = await findProjectInScope(
    tx,
    me,
    viewGrant,
    projectId,
    registry,
    true,
  );
  if (!target) throw notFound("Project not found.");
  if (clientState.archivedAt) throw conflict(ARCHIVED_CLIENT_MESSAGE);
  if (target.archivedAt && !opts.allowArchived)
    throw conflict(ARCHIVED_PROJECT_MESSAGE);
  if (
    opts.expectedVersion !== undefined &&
    target.version !== opts.expectedVersion
  ) {
    throw conflict(STALE_MESSAGE);
  }
  return { me, viewGrant, target, clientState };
}

/** A status row, optionally locked FOR SHARE (a concurrent deactivation waits). */
export async function findStatus(
  tx: DbExecutor,
  statusId: string,
  lock = false,
) {
  const q = tx
    .select({
      id: projectStatus.id,
      label: projectStatus.label,
      category: projectStatus.category,
      color: projectStatus.color,
      isActive: projectStatus.isActive,
      isDefault: projectStatus.isDefault,
      version: projectStatus.version,
    })
    .from(projectStatus)
    .where(eq(projectStatus.id, statusId))
    .limit(1);
  const rows = lock ? await q.for("share") : await q;
  return rows[0];
}

/** The default status (active, open category), locked FOR SHARE. */
export async function defaultStatus(tx: DbExecutor) {
  const [row] = await tx
    .select({
      id: projectStatus.id,
      label: projectStatus.label,
      category: projectStatus.category,
    })
    .from(projectStatus)
    .where(
      and(eq(projectStatus.isDefault, true), eq(projectStatus.isActive, true)),
    )
    .for("share");
  if (!row) throw conflict("No default project status is configured.");
  return row;
}

/**
 * The client condition for the actor's clients.view scope: undefined when
 * every client is visible, SQL false when none is. Used to decide whether a
 * project's client may be named in project results (projects never reveal
 * clients their viewer cannot see).
 */
export function visibleClientCondition(actor: Actor, registry: Registry) {
  const g = grantOf(actor, "clients.view", registry);
  if (!g) return sql`false`;
  return scopeWhere(actor, g, registry);
}

/**
 * Active employees with an active role: the only valid new owners and
 * assignees. Locks the employee rows FOR SHARE (sorted by id, so two
 * transactions lock them in the same order), so a concurrent deactivation
 * waits.
 */
export async function lockActiveEmployees(
  tx: DbExecutor,
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const sorted = [...new Set(userIds)].sort();
  const rows = await tx
    .select({
      userId: employee.userId,
      status: employee.status,
      roleActive: role.isActive,
      roleArchivedAt: role.archivedAt,
    })
    .from(employee)
    .innerJoin(role, eq(role.id, employee.roleId))
    .where(inArray(employee.userId, sorted))
    .orderBy(asc(employee.userId))
    .for("share", { of: employee });
  return new Set(
    rows
      .filter((r) => r.status === "active" && r.roleActive && !r.roleArchivedAt)
      .map((r) => r.userId),
  );
}

/** Names for a set of user ids (display and audit only). */
export async function userNames(
  tx: DbExecutor,
  ids: readonly (string | null)[],
): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((i): i is string => !!i))];
  if (list.length === 0) return new Map();
  const rows = await tx
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(inArray(user.id, list));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Active employees with an active role, for pickers: id and name only. */
export async function activeEmployeeOptions(tx: DbExecutor) {
  const rows = await tx
    .select({ id: user.id, name: user.name })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .innerJoin(role, eq(role.id, employee.roleId))
    .where(
      and(
        eq(employee.status, "active"),
        eq(role.isActive, true),
        isNull(role.archivedAt),
      ),
    )
    .orderBy(asc(user.name));
  return rows.map((r) => ({ value: r.id, label: r.name, active: true }));
}

// ---------------------------------------------------------------- errors

type PgErrorFields = { code?: string; constraint?: string; message?: string };

function pgFields(e: unknown): PgErrorFields {
  const c = (e as { cause?: PgErrorFields })?.cause;
  const d = e as PgErrorFields;
  const pg = c?.code ? c : d;
  return { code: pg?.code, constraint: pg?.constraint, message: pg?.message };
}

/**
 * Exact messages of the project triggers in migration 0007, mapped to
 * friendly messages. A test raises each one against the database so the two
 * stay in sync. Anything else gets the generic translation (no database
 * details).
 */
export const PROJECT_GUARD_MESSAGES: Readonly<Record<string, string>> = {
  "Projects of an archived client are read-only; restore the client first":
    ARCHIVED_CLIENT_MESSAGE,
  "An archived project is read-only; restore it first":
    ARCHIVED_PROJECT_MESSAGE,
  "New projects need an active client":
    "Projects can only be created for active clients.",
  "Reopening a project needs an active client":
    "Activate the client before reopening this project.",
  "A closed project must be reopened before it can be closed differently":
    "Reopen the project before moving it to another closed status.",
  "An inactive project status cannot be chosen":
    "This status is inactive and cannot be chosen.",
  "Only active employees can be assigned to projects":
    "Only active employees can be assigned to projects.",
  "Every status category needs at least one active status":
    "Each status category needs at least one active status.",
  "Exactly one default project status is required":
    "Exactly one default status is required.",
};

export function rethrowProjectError(e: unknown): never {
  if (e instanceof AppError) throw e;
  const { code, constraint, message } = pgFields(e);
  if (message !== undefined && Object.hasOwn(PROJECT_GUARD_MESSAGES, message)) {
    throw conflict(PROJECT_GUARD_MESSAGES[message]);
  }
  if (code === "23505") {
    if (constraint === "project_assignment_current_uq")
      throw conflict("This employee is already assigned to the project.");
    if (constraint === "project_status_label_lower_uq")
      throw conflict("A status with this label already exists.", {
        field: "label",
      });
    if (
      constraint === "project_status_default_uq" ||
      constraint === "project_zoho_application_pk" ||
      constraint === "project_pricing_pkey"
    )
      throw conflict(
        "Another change happened at the same time. Please try again.",
      );
  }
  translateDbError(e);
}
