// Projects: create, edit, read, list and Kanban. Every mutation authorises
// the actor, re-reads them under lock inside the transaction (lockActor),
// finds the project inside the actor's projects.view scope, locks the
// client (FOR SHARE) and then the project (FOR UPDATE), applies field
// permissions, uses optimistic locking (project.version) and writes an audit
// entry in the same transaction. Projects are never deleted.
//
// Field permissions (projects.fields.*):
// - internal_notes: internalNotes, cancellationReason. Text never audited.
// - pricing: see pricing-service.ts; never selected for actors without Read.
// Descriptions and client-visible notes are not protected among staff, but
// their text is never written to the audit log either (change markers only).
//
// Client disclosure: a project names its client (code and name) only to
// viewers who can see that client through clients.view. Search, sorting and
// the client filter follow the same rule, so a project viewer learns nothing
// about clients outside their client scope.
import "server-only";
import {
  type SQL,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { user } from "@/db/schema";
import { addDays, companyToday } from "@/lib/company-time";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import {
  type Grant,
  authorize,
  can,
  grantOf,
} from "@/server/core/authz/authorize";
import {
  conflict,
  forbidden,
  notFound,
  validation,
} from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  assertWritableFields,
  canField,
  maskFields,
} from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  type MemberWork,
  applyOwnerChange,
  inactiveOwnerCondition,
  lockCurrentTeam,
  lockMemberWork,
  throwTaskGuardError,
} from "../tasks/public-api";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import {
  assertClientOpenForNewWork,
  manageableClientCondition,
  mayManageClient,
} from "../clients/public-api";
import { client } from "../clients/schema";
import {
  type Option,
  assertSelectableReferenceItem,
  referenceOptions,
} from "../reference-data/options";
import { referenceItem } from "../reference-data/schema";
import {
  CLOSED_CATEGORIES,
  OPEN_CATEGORIES,
  PRIORITY_RANK,
  isClosedCategory,
} from "./constants";
import {
  type ProjectRecord,
  activeEmployeeOptions,
  defaultStatus,
  findProjectInScope,
  lockActiveEmployees,
  lockProjectForChange,
  rethrowProjectError,
  userNames,
  visibleClientCondition,
} from "./repository";
import {
  type ProjectPricingModel,
  type ProjectPriority,
  type ProjectStatusCategory,
  type RecordVisibility,
  project,
  projectAssignment,
  projectLink,
  projectPricing,
  projectStatus,
  projectZohoApplication,
} from "./schema";
import {
  PROJECT_FIELDS,
  type ProjectField,
  createProjectSchema,
  listProjectsSchema,
  kanbanSchema,
  presentKeys,
  projectIdSchema,
  updateProjectSchema,
} from "./validation";

export const MODULE = "projects";
export const PROJECT_PAGE_SIZE = 25;
export const KANBAN_OPEN_LIMIT = 100;
export const KANBAN_CLOSED_LIMIT = 50;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const ownerUser = alias(user, "owner_user");
const marketplaceRef = alias(referenceItem, "marketplace_ref");

// ---------------------------------------------------------------- helpers

/** Field-permission check on every property that is being written. */
export function assertWritable(
  actor: Actor,
  props: readonly string[],
  registry: Registry,
) {
  assertWritableFields(
    actor,
    MODULE,
    Object.fromEntries(props.map((p) => [p, true])),
    registry,
  );
}

/** Choosing an owner other than yourself needs projects.view at All. */
function assertMayChooseOwner(viewGrant: Grant) {
  if (viewGrant.scope !== "all") {
    throw forbidden(
      "Changing a project's owner needs access to all projects.",
      {
        field: "ownerUserId",
      },
    );
  }
}

async function assertActiveOwner(tx: Tx, userId: string) {
  const ok = await lockActiveEmployees(tx, [userId]);
  if (!ok.has(userId)) {
    throw conflict("Choose an active employee as the owner.", {
      field: "ownerUserId",
    });
  }
}

/** Zoho applications being newly chosen must be active items (locked, sorted). */
async function assertSelectableZohoApps(tx: Tx, ids: readonly string[]) {
  for (const id of [...ids].sort()) {
    await assertSelectableReferenceItem(
      tx,
      "zoho_application",
      id,
      "zohoApplicationIds",
    );
  }
}

/**
 * Projects of the same client with the same name (ignoring case), inside the
 * caller's project scope only. Projects outside the scope are never counted
 * or returned.
 */
export async function sameNameProjectsInScope(
  tx: Tx | typeof db,
  actor: Actor,
  viewGrant: Grant,
  clientId: string,
  name: string,
  registry: Registry,
  excludeProjectId?: string,
) {
  return tx
    .select({
      id: project.id,
      code: project.code,
      name: project.name,
      archivedAt: project.archivedAt,
    })
    .from(project)
    .where(
      and(
        eq(project.clientId, clientId),
        sql`lower(${project.name}) = lower(${name})`,
        scopeWhere(actor, viewGrant, registry),
        excludeProjectId
          ? sql`${project.id} <> ${excludeProjectId}`
          : undefined,
      ),
    )
    .orderBy(asc(project.createdAt))
    .limit(5);
}

export async function assertNoDuplicateName(
  tx: Tx,
  me: Actor,
  viewGrant: Grant,
  clientId: string,
  name: string,
  registry: Registry,
  excludeProjectId?: string,
) {
  const dups = await sameNameProjectsInScope(
    tx,
    me,
    viewGrant,
    clientId,
    name,
    registry,
    excludeProjectId,
  );
  if (dups.length > 0) {
    throw conflict(
      "This client already has a project with this name. Check it is not the same project.",
      {
        reason: "possible_duplicate",
        field: "name",
        duplicates: dups.map((d) => ({
          id: d.id,
          code: d.code,
          name: d.name,
          archived: d.archivedAt !== null,
        })),
      },
    );
  }
}

/**
 * The client must be one the actor can see through clients.view (any
 * scope, including clients reached through projects) and open for new work
 * (active, not archived; locked FOR SHARE).
 */
export async function assertClientForNewProject(
  tx: Tx,
  me: Actor,
  clientId: string,
  registry: Registry,
) {
  const clientGrant = grantOf(me, "clients.view", registry);
  if (!clientGrant) throw notFound("Client not found.");
  // Locked FOR SHARE: a concurrent owner change, deactivation or archive of
  // the client waits for this transaction, or is seen after it commits (a
  // new READ COMMITTED snapshot once the lock is granted). The actor's
  // grants are locked by lockActor, so a revocation cannot interleave.
  const [target] = await tx
    .select({ id: client.id, ownerUserId: client.ownerUserId })
    .from(client)
    .where(and(eq(client.id, clientId), scopeWhere(me, clientGrant, registry)))
    .limit(1)
    .for("share");
  if (!target) throw notFound("Client not found.");
  // Visibility through a project assignment is read-only: new projects need
  // ownership of the client or clients.view at All (approved 2026-12-16).
  if (!mayManageClient(me, clientGrant, target.ownerUserId)) {
    throw forbidden(
      "Only the client's owner or someone with access to all clients can create projects for this client.",
      { field: "clientId" },
    );
  }
  try {
    await assertClientOpenForNewWork(tx, clientId);
  } catch (e) {
    if ((e as { code?: string }).code === "CONFLICT") {
      throw conflict("Projects can only be created for active clients.", {
        field: "clientId",
      });
    }
    throw e;
  }
}

/** Audit view of project properties: long texts are replaced by markers. */
const TEXT_FIELDS = new Set(["description", "clientNotes", "internalNotes"]);

function auditValues(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (TEXT_FIELDS.has(k)) {
      if (v !== null && v !== undefined) out[`${k}Changed`] = true;
      continue;
    }
    out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------- create

export async function createProject(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ projectId: string; code: string }> {
  authorize(actor, "projects.create", registry);
  const data = parseInput(createProjectSchema, input);
  const written = PROJECT_FIELDS.filter((k) => {
    const v = data[k as keyof typeof data];
    return (
      v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)
    );
  });
  assertWritable(actor, written, registry);

  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      authorize(me, "projects.create", registry);
      const viewGrant = authorize(me, "projects.view", registry);
      assertWritable(me, written, registry);
      if (data.visibility !== "internal")
        authorize(me, "projects.manage_visibility", registry);

      await assertClientForNewProject(tx, me, data.clientId, registry);

      const ownerUserId = data.ownerUserId ?? me.userId;
      if (ownerUserId !== me.userId) {
        assertMayChooseOwner(viewGrant);
        await assertActiveOwner(tx, ownerUserId);
      }
      const status = await defaultStatus(tx);
      if (data.marketplaceId) {
        await assertSelectableReferenceItem(
          tx,
          "marketplace",
          data.marketplaceId,
          "marketplaceId",
        );
      }
      await assertSelectableZohoApps(tx, data.zohoApplicationIds);
      if (!data.confirmDuplicate) {
        await assertNoDuplicateName(
          tx,
          me,
          viewGrant,
          data.clientId,
          data.name,
          registry,
        );
      }

      const values = {
        name: data.name,
        clientId: data.clientId,
        ownerUserId,
        statusId: status.id,
        statusCategory: status.category,
        priority: data.priority as ProjectPriority,
        description: data.description,
        clientNotes: data.clientNotes,
        internalNotes: data.internalNotes,
        marketplaceId: data.marketplaceId,
        plannedStartDate: data.plannedStartDate,
        deadline: data.deadline,
        visibility: data.visibility,
      };
      const [row] = await tx
        .insert(project)
        .values({ ...values, createdBy: me.userId, updatedBy: me.userId })
        .returning({ id: project.id, code: project.code });
      if (data.zohoApplicationIds.length) {
        await tx.insert(projectZohoApplication).values(
          data.zohoApplicationIds.map((referenceItemId) => ({
            projectId: row.id,
            referenceItemId,
            addedBy: me.userId,
          })),
        );
      }

      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.created",
        entityType: "project",
        entityId: row.id,
        after: {
          code: row.code,
          ...auditValues(values),
          statusLabel: status.label,
          zohoApplicationIds: data.zohoApplicationIds,
        },
        context: auditContext(me),
      });
      return { projectId: row.id, code: row.code };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}

// ---------------------------------------------------------------- update

export async function updateProject(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, "projects.update", registry);
  const data = parseInput(updateProjectSchema, input);
  const keys = presentKeys(input, PROJECT_FIELDS);
  assertWritable(actor, keys, registry);

  try {
    return await db.transaction(async (tx) => {
      const { me, viewGrant, target } = await lockProjectForChange(
        tx,
        actor,
        ["projects.update"],
        data.projectId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      assertWritable(me, keys, registry);

      const values = data as unknown as Record<ProjectField, unknown>;
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      const set: Record<string, unknown> = {};
      for (const k of keys) {
        if (k === "zohoApplicationIds") continue;
        const next = values[k] ?? null;
        if (
          (k === "name" || k === "priority" || k === "visibility") &&
          next === null
        )
          continue;
        if (k === "ownerUserId" && next === null) {
          throw conflict("A project must have an owner.", {
            field: "ownerUserId",
          });
        }
        const current = (target as Record<string, unknown>)[k];
        if (next === current) continue;
        set[k] = next;
        if (TEXT_FIELDS.has(k)) {
          after[`${k}Changed`] = true;
        } else {
          before[k] = current;
          after[k] = next;
        }
      }

      // Forms may send the current value; only a change needs the permission.
      if (Object.hasOwn(set, "visibility"))
        authorize(me, "projects.manage_visibility", registry);

      // Zoho applications: replace the selection.
      let added: string[] = [];
      let removed: string[] = [];
      if (keys.includes("zohoApplicationIds") && data.zohoApplicationIds) {
        const current = (
          await tx
            .select({ id: projectZohoApplication.referenceItemId })
            .from(projectZohoApplication)
            .where(eq(projectZohoApplication.projectId, target.id))
        ).map((r) => r.id);
        const next = data.zohoApplicationIds;
        added = next.filter((id) => !current.includes(id));
        removed = current.filter((id) => !next.includes(id));
        if (added.length || removed.length) {
          before.zohoApplicationIds = current;
          after.zohoApplicationIds = next;
        }
      }

      if (Object.keys(set).length === 0 && !added.length && !removed.length) {
        return { changed: false, version: target.version };
      }

      // Tasks (C3): unless the previous owner is still a current team member
      // (then they stay eligible and keep their tasks), their open tasks here
      // pass to the new owner and their task assignments end. Locked before
      // the new owner's employee row: project → tasks → employee.
      let ownerWork: MemberWork | null = null;
      if (Object.hasOwn(set, "ownerUserId")) {
        assertMayChooseOwner(viewGrant);
        const onTeam = await lockCurrentTeam(tx, target.id, [
          target.ownerUserId,
        ]);
        ownerWork = onTeam.has(target.ownerUserId)
          ? null
          : await lockMemberWork(tx, target.id, target.ownerUserId);
        await assertActiveOwner(tx, set.ownerUserId as string);
        const names = await userNames(tx, [
          target.ownerUserId,
          set.ownerUserId as string,
        ]);
        before.ownerName = names.get(target.ownerUserId) ?? null;
        after.ownerName = names.get(set.ownerUserId as string) ?? null;
      }
      if (Object.hasOwn(set, "marketplaceId") && set.marketplaceId !== null) {
        await assertSelectableReferenceItem(
          tx,
          "marketplace",
          set.marketplaceId as string,
          "marketplaceId",
        );
      }
      const start = (
        Object.hasOwn(set, "plannedStartDate")
          ? set.plannedStartDate
          : target.plannedStartDate
      ) as string | null;
      const deadline = (
        Object.hasOwn(set, "deadline") ? set.deadline : target.deadline
      ) as string | null;
      if (start && deadline && deadline < start) {
        throw validation(
          "The deadline cannot be before the planned start date.",
          {
            issues: [
              {
                path: "deadline",
                message:
                  "The deadline cannot be before the planned start date.",
              },
            ],
          },
        );
      }
      if (Object.hasOwn(set, "name") && !data.confirmDuplicate) {
        const same =
          (set.name as string).toLowerCase() === target.name.toLowerCase();
        if (!same) {
          await assertNoDuplicateName(
            tx,
            me,
            viewGrant,
            target.clientId,
            set.name as string,
            registry,
            target.id,
          );
        }
      }
      await assertSelectableZohoApps(tx, added);
      if (removed.length) {
        await tx
          .delete(projectZohoApplication)
          .where(
            and(
              eq(projectZohoApplication.projectId, target.id),
              inArray(projectZohoApplication.referenceItemId, removed),
            ),
          );
      }
      if (added.length) {
        await tx.insert(projectZohoApplication).values(
          added.map((referenceItemId) => ({
            projectId: target.id,
            referenceItemId,
            addedBy: me.userId,
          })),
        );
      }

      const version = target.version + 1;
      await tx
        .update(project)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(project.id, target.id));
      if (Object.hasOwn(set, "ownerUserId")) {
        await applyOwnerChange(
          tx,
          { userId: me.userId, context: auditContext(me) },
          ownerWork,
          set.ownerUserId as string,
        );
      }

      const changedKeys = [
        ...Object.keys(set),
        ...(added.length || removed.length ? ["zohoApplicationIds"] : []),
      ];
      const only = (k: string) =>
        changedKeys.length === 1 && changedKeys[0] === k;
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: only("ownerUserId")
          ? "project.owner_changed"
          : only("priority")
            ? "project.priority_changed"
            : only("visibility")
              ? "project.visibility_changed"
              : "project.updated",
        entityType: "project",
        entityId: target.id,
        before,
        after,
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    throwTaskGuardError(e);
    rethrowProjectError(e);
  }
}

// ---------------------------------------------------------------- read

export interface FieldAccess {
  notesRead: boolean;
  notesEdit: boolean;
  pricingRead: boolean;
  pricingEdit: boolean;
}

export function fieldAccess(actor: Actor, registry: Registry): FieldAccess {
  return {
    notesRead: canField(actor, MODULE, "internal_notes", "read", registry),
    notesEdit: canField(actor, MODULE, "internal_notes", "edit", registry),
    pricingRead: canField(actor, MODULE, "pricing", "read", registry),
    pricingEdit: canField(actor, MODULE, "pricing", "edit", registry),
  };
}

export interface ClientRef {
  id: string;
  code: string;
  name: string;
  status: "active" | "inactive";
  archived: boolean;
}

export interface StatusRef {
  id: string;
  label: string;
  category: ProjectStatusCategory;
  color: string;
  active: boolean;
}

export interface AssignmentView {
  id: string;
  userId: string;
  name: string;
  employeeActive: boolean;
  assignedAt: Date;
  assignedByName: string | null;
  removedAt: Date | null;
  removedByName: string | null;
}

export interface LinkView {
  id: string;
  title: string;
  url: string;
  visibility: RecordVisibility;
  version: number;
  createdAt: Date;
}

export interface PricingView {
  pricingModel: ProjectPricingModel;
  currencyCode: string;
  agreedAmount: string | null;
  hourlyRate: string | null;
  version: number;
}

export interface ProjectDetail {
  id: string;
  code: string;
  name: string;
  /** Null when the viewer cannot see this client (clients.view scope). */
  client: ClientRef | null;
  owner: { userId: string; name: string; active: boolean };
  status: StatusRef;
  priority: ProjectPriority;
  description: string | null;
  clientNotes: string | null;
  internalNotes?: string | null;
  cancellationReason?: string | null;
  marketplace: { id: string; label: string; active: boolean } | null;
  zohoApplications: { id: string; label: string; active: boolean }[];
  plannedStartDate: string | null;
  deadline: string | null;
  overdue: boolean;
  actualCompletionDate: string | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  archived: boolean;
  archivedAt: Date | null;
  clientArchived: boolean;
  clientActive: boolean;
  visibility: RecordVisibility;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  assignments: AssignmentView[];
  links: LinkView[];
  /** Present only for readers of projects.fields.pricing. */
  pricing?: PricingView | null;
  fields: FieldAccess;
  today: string;
  /**
   * The owner is inactive (older projects, C3): shown to viewers with
   * projects.view at All. No task can be created or reopened until an
   * active owner is set.
   */
  ownerWarning: boolean;
  allowed: {
    update: boolean;
    changeOwner: boolean;
    manageAssignments: boolean;
    changeStatus: boolean;
    cancel: boolean;
    reopen: boolean;
    archive: boolean;
    restore: boolean;
    manageLinks: boolean;
    duplicate: boolean;
    editPricing: boolean;
    viewActivity: boolean;
    /** Publish or hide; an archived project can only be hidden. */
    manageVisibility: boolean;
  };
}

function isOverdue(
  deadline: string | null,
  category: ProjectStatusCategory,
  today: string,
): boolean {
  return (
    deadline !== null && deadline < today && OPEN_CATEGORIES.includes(category)
  );
}

const projectColumnsForDetail = {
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
  cancellationReason: project.cancellationReason,
  marketplaceId: project.marketplaceId,
  plannedStartDate: project.plannedStartDate,
  deadline: project.deadline,
  actualCompletionDate: project.actualCompletionDate,
  completedAt: project.completedAt,
  cancelledAt: project.cancelledAt,
  archivedAt: project.archivedAt,
  visibility: project.visibility,
  version: project.version,
  createdAt: project.createdAt,
  updatedAt: project.updatedAt,
};

/** SQL: true when the project's client is visible to the actor. */
function clientVisibleExpr(actor: Actor, registry: Registry): SQL {
  const cond = visibleClientCondition(actor, registry);
  return cond === undefined ? sql`true` : sql`(${cond})`;
}

export async function getProject(
  actor: Actor,
  projectId: string,
  registry: Registry = appRegistry,
): Promise<ProjectDetail> {
  const viewGrant = authorize(actor, "projects.view", registry);
  const id = parseInput(projectIdSchema, projectId);
  const [row] = await db
    .select({
      p: projectColumnsForDetail,
      clientCode: client.code,
      clientName: client.name,
      clientStatus: client.status,
      clientArchivedAt: client.archivedAt,
      clientVisible: sql<boolean>`${clientVisibleExpr(actor, registry)}`,
      statusLabel: projectStatus.label,
      statusColor: projectStatus.color,
      statusActive: projectStatus.isActive,
      ownerName: ownerUser.name,
      marketplaceLabel: marketplaceRef.label,
      marketplaceActive: marketplaceRef.isActive,
      marketplaceArchived: marketplaceRef.archivedAt,
    })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .innerJoin(projectStatus, eq(projectStatus.id, project.statusId))
    .leftJoin(ownerUser, eq(ownerUser.id, project.ownerUserId))
    .leftJoin(marketplaceRef, eq(marketplaceRef.id, project.marketplaceId))
    .where(and(eq(project.id, id), scopeWhere(actor, viewGrant, registry)))
    .limit(1);
  if (!row) throw notFound("Project not found.");
  const p = row.p;
  const today = companyToday();
  const fields = fieldAccess(actor, registry);

  const [zoho, assignmentRows, linkRows, ownerActive] = await Promise.all([
    db
      .select({
        id: referenceItem.id,
        label: referenceItem.label,
        isActive: referenceItem.isActive,
        archivedAt: referenceItem.archivedAt,
      })
      .from(projectZohoApplication)
      .innerJoin(
        referenceItem,
        eq(referenceItem.id, projectZohoApplication.referenceItemId),
      )
      .where(eq(projectZohoApplication.projectId, p.id))
      .orderBy(
        asc(referenceItem.sortOrder),
        asc(sql`lower(${referenceItem.label})`),
      ),
    assignmentsOf(p.id),
    db
      .select({
        id: projectLink.id,
        title: projectLink.title,
        url: projectLink.url,
        visibility: projectLink.visibility,
        version: projectLink.version,
        createdAt: projectLink.createdAt,
      })
      .from(projectLink)
      .where(
        and(eq(projectLink.projectId, p.id), isNull(projectLink.removedAt)),
      )
      .orderBy(asc(projectLink.createdAt)),
    activeEmployeeSet([p.ownerUserId]),
  ]);

  // Pricing is selected only for readers of the pricing field group.
  let pricing: PricingView | null | undefined;
  if (fields.pricingRead) {
    const [pr] = await db
      .select({
        pricingModel: projectPricing.pricingModel,
        currencyCode: projectPricing.currencyCode,
        agreedAmount: projectPricing.agreedAmount,
        hourlyRate: projectPricing.hourlyRate,
        version: projectPricing.version,
      })
      .from(projectPricing)
      .where(eq(projectPricing.projectId, p.id));
    pricing = pr ?? null;
  }

  const archived = p.archivedAt !== null;
  const clientArchived = row.clientArchivedAt !== null;
  const readOnly = archived || clientArchived;
  const may = (key: string) => !readOnly && can(actor, key, registry);
  const closed = isClosedCategory(p.statusCategory);

  const detail = {
    id: p.id,
    code: p.code,
    name: p.name,
    client: row.clientVisible
      ? {
          id: p.clientId,
          code: row.clientCode,
          name: row.clientName,
          status: row.clientStatus,
          archived: clientArchived,
        }
      : null,
    owner: {
      userId: p.ownerUserId,
      name: row.ownerName ?? "",
      active: ownerActive.has(p.ownerUserId),
    },
    status: {
      id: p.statusId,
      label: row.statusLabel,
      category: p.statusCategory,
      color: row.statusColor,
      active: row.statusActive,
    },
    priority: p.priority,
    description: p.description,
    clientNotes: p.clientNotes,
    internalNotes: p.internalNotes,
    cancellationReason: p.cancellationReason,
    marketplace: p.marketplaceId
      ? {
          id: p.marketplaceId,
          label: row.marketplaceLabel ?? "",
          active: !!row.marketplaceActive && !row.marketplaceArchived,
        }
      : null,
    zohoApplications: zoho.map((z) => ({
      id: z.id,
      label: z.label,
      active: z.isActive && !z.archivedAt,
    })),
    plannedStartDate: p.plannedStartDate,
    deadline: p.deadline,
    overdue: isOverdue(p.deadline, p.statusCategory, today),
    actualCompletionDate: p.actualCompletionDate,
    completedAt: p.completedAt,
    cancelledAt: p.cancelledAt,
    archived,
    archivedAt: p.archivedAt,
    clientArchived,
    clientActive: row.clientStatus === "active" && !clientArchived,
    visibility: p.visibility,
    version: p.version,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    assignments: assignmentRows,
    links: linkRows,
    ...(pricing !== undefined ? { pricing } : {}),
  };
  return {
    ...(maskFields(actor, MODULE, detail, registry) as typeof detail),
    fields,
    today,
    ownerWarning:
      !archived && !ownerActive.has(p.ownerUserId) && viewGrant.scope === "all",
    allowed: {
      update: may("projects.update"),
      changeOwner: may("projects.update") && viewGrant.scope === "all",
      manageAssignments: may("projects.manage_assignments"),
      changeStatus: may("projects.change_status"),
      cancel: may("projects.cancel") && !closed,
      reopen: may("projects.reopen") && closed && row.clientStatus === "active",
      archive: may("projects.archive") && closed,
      restore:
        archived && !clientArchived && can(actor, "projects.restore", registry),
      manageLinks: may("projects.manage_links"),
      duplicate: can(actor, "projects.duplicate", registry),
      editPricing: may("projects.update") && fields.pricingEdit,
      viewActivity: can(actor, "projects.view_activity", registry),
      manageVisibility:
        !clientArchived &&
        (!archived || p.visibility === "client_visible") &&
        can(actor, "projects.manage_visibility", registry),
    },
  };
}

async function activeEmployeeSet(ids: string[]): Promise<Set<string>> {
  const rows = await db
    .select({ id: employee.userId })
    .from(employee)
    .where(and(inArray(employee.userId, ids), eq(employee.status, "active")));
  return new Set(rows.map((r) => r.id));
}

/** Every assignment period of a project (current first), with names. */
export async function assignmentsOf(
  projectId: string,
): Promise<AssignmentView[]> {
  const assignee = alias(user, "assignee_user");
  const rows = await db
    .select({
      id: projectAssignment.id,
      userId: projectAssignment.userId,
      name: assignee.name,
      employeeStatus: employee.status,
      assignedAt: projectAssignment.assignedAt,
      assignedBy: projectAssignment.assignedBy,
      removedAt: projectAssignment.removedAt,
      removedBy: projectAssignment.removedBy,
    })
    .from(projectAssignment)
    .innerJoin(assignee, eq(assignee.id, projectAssignment.userId))
    .innerJoin(employee, eq(employee.userId, projectAssignment.userId))
    .where(eq(projectAssignment.projectId, projectId))
    .orderBy(
      sql`${projectAssignment.removedAt} is not null`,
      desc(projectAssignment.assignedAt),
    );
  const names = await userNames(
    db,
    rows.flatMap((r) => [r.assignedBy, r.removedBy]),
  );
  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    name: r.name,
    employeeActive: r.employeeStatus === "active",
    assignedAt: r.assignedAt,
    assignedByName: r.assignedBy ? (names.get(r.assignedBy) ?? null) : null,
    removedAt: r.removedAt,
    removedByName: r.removedBy ? (names.get(r.removedBy) ?? null) : null,
  }));
}

// ---------------------------------------------------------------- list

export interface ProjectRow {
  id: string;
  code: string;
  name: string;
  client: { id: string; code: string; name: string } | null;
  status: StatusRef;
  priority: ProjectPriority;
  ownerName: string | null;
  plannedStartDate: string | null;
  deadline: string | null;
  overdue: boolean;
  archived: boolean;
  version: number;
  updatedAt: Date;
}

function escapeLike(s: string) {
  return `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
}

type ListFilters = Omit<
  ReturnType<typeof listProjectsSchema.parse>,
  "sort" | "dir" | "page"
>;

/**
 * Conditions shared by the list, Kanban and counts: record scope, archive
 * filter and every user filter. Client-based search and filtering apply
 * only to clients the actor can see.
 */
function listConditions(
  actor: Actor,
  grant: Grant,
  f: Partial<ListFilters>,
  registry: Registry,
  today: string,
): SQL | undefined {
  const visibleClient = clientVisibleExpr(actor, registry);
  const conds: (SQL | undefined)[] = [scopeWhere(actor, grant, registry)];
  switch (f.archive ?? "current") {
    case "current":
      conds.push(isNull(project.archivedAt));
      break;
    case "archived":
      conds.push(isNotNull(project.archivedAt));
      break;
    case "all":
      break;
  }
  if (f.clientId) conds.push(eq(project.clientId, f.clientId), visibleClient);
  if (f.statusId) conds.push(eq(project.statusId, f.statusId));
  if (f.category) conds.push(eq(project.statusCategory, f.category));
  if (f.priority) conds.push(eq(project.priority, f.priority));
  if (f.ownerUserId) conds.push(eq(project.ownerUserId, f.ownerUserId));
  if (f.marketplaceId) conds.push(eq(project.marketplaceId, f.marketplaceId));
  if (f.assigneeUserId) {
    conds.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(projectAssignment)
          .where(
            and(
              eq(projectAssignment.projectId, project.id),
              eq(projectAssignment.userId, f.assigneeUserId),
              isNull(projectAssignment.removedAt),
            ),
          ),
      ),
    );
  }
  if (f.zohoApplicationId) {
    conds.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(projectZohoApplication)
          .where(
            and(
              eq(projectZohoApplication.projectId, project.id),
              eq(projectZohoApplication.referenceItemId, f.zohoApplicationId),
            ),
          ),
      ),
    );
  }
  switch (f.deadline) {
    case "overdue":
      conds.push(
        lt(project.deadline, today),
        inArray(project.statusCategory, [...OPEN_CATEGORIES]),
      );
      break;
    case "week":
      conds.push(
        sql`${project.deadline} between ${today} and ${addDays(today, 7)}`,
      );
      break;
    case "month":
      conds.push(
        sql`${project.deadline} between ${today} and ${addDays(today, 30)}`,
      );
      break;
    case "none":
      conds.push(isNull(project.deadline));
      break;
  }
  if (f.search) {
    const term = escapeLike(f.search);
    // Client names and codes are searched only for visible clients, so
    // results and totals reveal nothing about hidden clients. Notes,
    // descriptions and pricing are never searched.
    conds.push(
      or(
        ilike(project.name, term),
        ilike(project.code, term),
        and(
          visibleClient,
          or(ilike(client.name, term), ilike(client.code, term)),
        ),
      ),
    );
  }
  return and(...conds.filter((c): c is SQL => c !== undefined));
}

function toRow(
  r: {
    id: string;
    code: string;
    name: string;
    clientId: string;
    clientCode: string;
    clientName: string;
    clientVisible: boolean;
    statusId: string;
    statusLabel: string;
    statusColor: string;
    statusActive: boolean;
    statusCategory: ProjectStatusCategory;
    priority: ProjectPriority;
    ownerName: string | null;
    plannedStartDate: string | null;
    deadline: string | null;
    archivedAt: Date | null;
    version: number;
    updatedAt: Date;
  },
  today: string,
): ProjectRow {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    client: r.clientVisible
      ? { id: r.clientId, code: r.clientCode, name: r.clientName }
      : null,
    status: {
      id: r.statusId,
      label: r.statusLabel,
      category: r.statusCategory,
      color: r.statusColor,
      active: r.statusActive,
    },
    priority: r.priority,
    ownerName: r.ownerName,
    plannedStartDate: r.plannedStartDate,
    deadline: r.deadline,
    overdue: isOverdue(r.deadline, r.statusCategory, today),
    archived: r.archivedAt !== null,
    version: r.version,
    updatedAt: r.updatedAt,
  };
}

function rowSelection(actor: Actor, registry: Registry) {
  return {
    id: project.id,
    code: project.code,
    name: project.name,
    clientId: project.clientId,
    clientCode: client.code,
    clientName: client.name,
    clientVisible: sql<boolean>`${clientVisibleExpr(actor, registry)}`,
    statusId: project.statusId,
    statusLabel: projectStatus.label,
    statusColor: projectStatus.color,
    statusActive: projectStatus.isActive,
    statusCategory: project.statusCategory,
    priority: project.priority,
    ownerName: ownerUser.name,
    plannedStartDate: project.plannedStartDate,
    deadline: project.deadline,
    archivedAt: project.archivedAt,
    version: project.version,
    updatedAt: project.updatedAt,
  };
}

const priorityRank = sql`case ${project.priority} ${sql.raw(
  Object.entries(PRIORITY_RANK)
    .map(([k, v]) => `when '${k}' then ${v}`)
    .join(" "),
)} end`;

export async function listProjects(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  rows: ProjectRow[];
  total: number;
  page: number;
  pageSize: number;
  scope: Grant["scope"];
  /**
   * Non-archived projects whose owner is inactive (C3), for viewers with
   * projects.view at All only.
   */
  inactiveOwnerCount?: number;
}> {
  const grant = authorize(actor, "projects.view", registry);
  const f = parseInput(listProjectsSchema, input);
  // Sorting and filtering never use protected fields; checked anyway so a
  // future option cannot silently expose one.
  assertQueryableFields(
    actor,
    MODULE,
    [f.sort, "priority", "deadline", "marketplaceId", "ownerUserId"],
    registry,
  );
  const today = companyToday();
  const where = listConditions(actor, grant, f, registry, today);

  const [{ total }] = await db
    .select({ total: count() })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(where);

  const dir = f.dir === "desc" ? desc : asc;
  const nulls = sql.raw(
    f.dir === "desc" ? "desc nulls last" : "asc nulls last",
  );
  const order: SQL[] = {
    updatedAt: [dir(project.updatedAt)],
    createdAt: [dir(project.createdAt)],
    // PRJ-100000 sorts after PRJ-99999.
    code: [dir(sql`length(${project.code})`), dir(project.code)],
    name: [dir(sql`lower(${project.name})`)],
    // Hidden clients sort as "no client" (last), never by their name.
    client: [
      sql`(case when ${clientVisibleExpr(actor, registry)} then lower(${client.name}) end) ${nulls}`,
    ],
    deadline: [sql`${project.deadline} ${nulls}`],
    plannedStartDate: [sql`${project.plannedStartDate} ${nulls}`],
    priority: [dir(priorityRank)],
    status: [dir(projectStatus.sortOrder)],
  }[f.sort];

  const raw = await db
    .select(rowSelection(actor, registry))
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .innerJoin(projectStatus, eq(projectStatus.id, project.statusId))
    .leftJoin(ownerUser, eq(ownerUser.id, project.ownerUserId))
    .where(where)
    .orderBy(...order, asc(project.id))
    .limit(PROJECT_PAGE_SIZE)
    .offset((f.page - 1) * PROJECT_PAGE_SIZE);

  let inactiveOwnerCount: number | undefined;
  if (grant.scope === "all") {
    const [{ n }] = await db
      .select({ n: count() })
      .from(project)
      .where(and(isNull(project.archivedAt), inactiveOwnerCondition()));
    inactiveOwnerCount = Number(n);
  }

  return {
    rows: raw.map((r) => toRow(r, today)),
    total: Number(total),
    page: f.page,
    pageSize: PROJECT_PAGE_SIZE,
    scope: grant.scope,
    ...(inactiveOwnerCount !== undefined ? { inactiveOwnerCount } : {}),
  };
}

// ---------------------------------------------------------------- Kanban

export interface KanbanColumn {
  status: StatusRef;
  total: number;
  /** Open columns: up to KANBAN_OPEN_LIMIT; closed: the latest KANBAN_CLOSED_LIMIT. */
  cards: ProjectRow[];
}

/**
 * One column per active status, plus inactive statuses that still hold
 * projects. Archived projects are not shown. Closed columns show the most
 * recently closed projects only. Moves use changeProjectStatus (same
 * permissions, lifecycle rules and version checks as everywhere else).
 */
export async function getKanban(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  columns: KanbanColumn[];
  allowed: { changeStatus: boolean; cancel: boolean; reopen: boolean };
  today: string;
}> {
  const grant = authorize(actor, "projects.view", registry);
  const f = parseInput(kanbanSchema, input);
  const today = companyToday();
  const where = listConditions(
    actor,
    grant,
    { ...f, archive: "current" },
    registry,
    today,
  );

  const counts = await db
    .select({ statusId: project.statusId, n: count() })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(where)
    .groupBy(project.statusId);
  const countOf = new Map(counts.map((c) => [c.statusId, Number(c.n)]));

  const statuses = await db
    .select({
      id: projectStatus.id,
      label: projectStatus.label,
      category: projectStatus.category,
      color: projectStatus.color,
      isActive: projectStatus.isActive,
    })
    .from(projectStatus)
    .orderBy(asc(projectStatus.sortOrder), asc(projectStatus.label));

  const columns: KanbanColumn[] = [];
  for (const s of statuses) {
    const total = countOf.get(s.id) ?? 0;
    if (!s.isActive && total === 0) continue;
    const closed = CLOSED_CATEGORIES.includes(s.category);
    const cards =
      total === 0
        ? []
        : await db
            .select(rowSelection(actor, registry))
            .from(project)
            .innerJoin(client, eq(client.id, project.clientId))
            .innerJoin(projectStatus, eq(projectStatus.id, project.statusId))
            .leftJoin(ownerUser, eq(ownerUser.id, project.ownerUserId))
            .where(and(where, eq(project.statusId, s.id)))
            .orderBy(
              ...(closed
                ? [
                    sql`coalesce(${project.completedAt}, ${project.cancelledAt}) desc nulls last`,
                  ]
                : [
                    desc(priorityRank),
                    sql`${project.deadline} asc nulls last`,
                  ]),
              asc(project.id),
            )
            .limit(closed ? KANBAN_CLOSED_LIMIT : KANBAN_OPEN_LIMIT);
    columns.push({
      status: {
        id: s.id,
        label: s.label,
        category: s.category,
        color: s.color,
        active: s.isActive,
      },
      total,
      cards: cards.map((r) => toRow(r, today)),
    });
  }
  return {
    columns,
    allowed: {
      changeStatus: can(actor, "projects.change_status", registry),
      cancel: can(actor, "projects.cancel", registry),
      reopen: can(actor, "projects.reopen", registry),
    },
    today,
  };
}

// ---------------------------------------------------------------- options

export interface StatusOption extends StatusRef {
  isDefault: boolean;
}

export async function statusOptions(): Promise<StatusOption[]> {
  const rows = await db
    .select({
      id: projectStatus.id,
      label: projectStatus.label,
      category: projectStatus.category,
      color: projectStatus.color,
      isActive: projectStatus.isActive,
      isDefault: projectStatus.isDefault,
    })
    .from(projectStatus)
    .orderBy(asc(projectStatus.sortOrder), asc(projectStatus.label));
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    category: r.category,
    color: r.color,
    active: r.isActive,
    isDefault: r.isDefault,
  }));
}

/**
 * Filter options for the project list (any projects.view holder). Clients,
 * owners and assignees are limited to those of projects in the actor's
 * scope, and clients additionally to clients the actor can see.
 */
export async function projectFilterOptions(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<{
  statuses: StatusOption[];
  clients: Option[];
  owners: Option[];
  assignees: Option[];
  zohoApplications: Option[];
  marketplaces: Option[];
}> {
  const grant = authorize(actor, "projects.view", registry);
  const inScope = scopeWhere(actor, grant, registry);
  const visible = visibleClientCondition(actor, registry);
  const clientRows = await db
    .selectDistinct({ id: client.id, code: client.code, name: client.name })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(and(inScope, visible))
    .orderBy(client.name, client.code, client.id)
    .limit(1000);
  const ownerRows = await db
    .selectDistinct({ id: user.id, name: user.name })
    .from(project)
    .innerJoin(user, eq(user.id, project.ownerUserId))
    .where(inScope)
    .orderBy(user.name, user.id);
  const assigneeRows = await db
    .selectDistinct({ id: user.id, name: user.name })
    .from(projectAssignment)
    .innerJoin(project, eq(project.id, projectAssignment.projectId))
    .innerJoin(user, eq(user.id, projectAssignment.userId))
    .where(and(inScope, isNull(projectAssignment.removedAt)))
    .orderBy(user.name, user.id);
  return {
    statuses: await statusOptions(),
    clients: clientRows.map((c) => ({
      value: c.id,
      label: `${c.name} (${c.code})`,
      active: true,
    })),
    owners: ownerRows.map((o) => ({
      value: o.id,
      label: o.name,
      active: true,
    })),
    assignees: assigneeRows.map((o) => ({
      value: o.id,
      label: o.name,
      active: true,
    })),
    zohoApplications: await referenceOptions(db, "zoho_application", {
      includeInactive: true,
    }),
    marketplaces: await referenceOptions(db, "marketplace", {
      includeInactive: true,
    }),
  };
}

export interface ClientChoice {
  id: string;
  code: string;
  name: string;
  /** The client's marketplace when it is active (pre-fills new projects). */
  marketplaceId: string | null;
}

/**
 * Options for the create / edit / duplicate forms: active clients the actor
 * can see, active marketplaces and Zoho applications, and possible owners
 * for actors with projects.view at All. Needs projects.create or
 * projects.update; never settings permissions.
 */
export async function projectFormOptions(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<{
  clients: ClientChoice[];
  marketplaces: Option[];
  zohoApplications: Option[];
  owners: Option[] | null;
  today: string;
}> {
  if (
    !can(actor, "projects.create", registry) &&
    !can(actor, "projects.update", registry)
  ) {
    authorize(actor, "projects.update", registry);
  }
  const viewGrant = grantOf(actor, "projects.view", registry);
  const clientGrant = grantOf(actor, "clients.view", registry);
  let clients: ClientChoice[] = [];
  if (clientGrant && can(actor, "projects.create", registry)) {
    const rows = await db
      .select({
        id: client.id,
        code: client.code,
        name: client.name,
        marketplaceId: client.marketplaceId,
        marketplaceActive: referenceItem.isActive,
        marketplaceArchived: referenceItem.archivedAt,
      })
      .from(client)
      .leftJoin(referenceItem, eq(referenceItem.id, client.marketplaceId))
      .where(
        and(
          eq(client.status, "active"),
          isNull(client.archivedAt),
          scopeWhere(actor, clientGrant, registry),
          // Only clients that accept new projects from this actor (owned,
          // or clients.view at All); not those reached through projects.
          manageableClientCondition(actor, clientGrant),
        ),
      )
      .orderBy(asc(sql`lower(${client.name})`), asc(client.code))
      .limit(2000);
    clients = rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      marketplaceId:
        r.marketplaceId && r.marketplaceActive && !r.marketplaceArchived
          ? r.marketplaceId
          : null,
    }));
  }
  return {
    clients,
    marketplaces: await referenceOptions(db, "marketplace"),
    zohoApplications: await referenceOptions(db, "zoho_application"),
    owners: viewGrant?.scope === "all" ? await activeEmployeeOptions(db) : null,
    today: companyToday(),
  };
}

/** For services in this module: the record, scoped and unlocked. */
export async function findVisibleProject(
  actor: Actor,
  projectId: string,
  registry: Registry,
): Promise<ProjectRecord | undefined> {
  const grant = authorize(actor, "projects.view", registry);
  return findProjectInScope(db, actor, grant, projectId, registry);
}
