// Activity history of one project: audit entries whose entity is that
// project (details, owner, status, assignments, links, pricing, archive).
// Gated by projects.view_activity and by the project being inside BOTH the
// actor's projects.view and projects.view_activity scopes. Payloads are
// masked with the actor's field permissions (pricing values, internal
// fields); note, description and reason texts are never stored in the audit
// log in the first place.
import "server-only";
import { and, count, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { maskAuditPayload, redactAuditPayloads } from "../audit/service";
import { findProjectInScope } from "./repository";
import { activityListSchema } from "./validation";

export const PROJECT_ACTIVITY_PAGE_SIZE = 25;

export interface ProjectActivityEntry {
  id: string;
  occurredAt: Date;
  action: string;
  actorUserId: string | null;
  actorName: string | null;
  actorType: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export async function listProjectActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  rows: ProjectActivityEntry[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const activityGrant = authorize(actor, "projects.view_activity", registry);
  const viewGrant = authorize(actor, "projects.view", registry);
  const { projectId, page } = parseInput(activityListSchema, input);
  const inView = await findProjectInScope(
    db,
    actor,
    viewGrant,
    projectId,
    registry,
  );
  const inActivity =
    inView &&
    (await findProjectInScope(db, actor, activityGrant, projectId, registry));
  if (!inView || !inActivity) throw notFound("Project not found.");

  const where = and(
    eq(auditLog.entityType, "project"),
    eq(auditLog.entityId, projectId),
  );
  const [{ total }] = await db
    .select({ total: count() })
    .from(auditLog)
    .where(where);
  const rows = await db
    .select({ entry: auditLog, actorName: user.name })
    .from(auditLog)
    .leftJoin(user, eq(user.id, auditLog.actorUserId))
    .where(where)
    .orderBy(desc(auditLog.occurredAt), desc(auditLog.id))
    .limit(PROJECT_ACTIVITY_PAGE_SIZE)
    .offset((page - 1) * PROJECT_ACTIVITY_PAGE_SIZE);

  const entries = rows.map(({ entry, actorName }) => ({
    id: entry.id,
    occurredAt: entry.occurredAt,
    action: entry.action,
    actorUserId: entry.actorUserId,
    actorName: actorName ?? null,
    actorType: entry.actorType,
    entityType: "project",
    before: maskAuditPayload(actor, "project", entry.before ?? null, registry),
    after: maskAuditPayload(actor, "project", entry.after ?? null, registry),
  }));
  // Link titles / URLs and inaccessible client ids are removed (also from
  // entries written before these rules).
  const redacted = await redactAuditPayloads(actor, entries, registry);
  return {
    rows: redacted.map(({ entityType: _t, ...e }) => {
      void _t;
      return e;
    }),
    total: Number(total),
    page,
    pageSize: PROJECT_ACTIVITY_PAGE_SIZE,
  };
}
