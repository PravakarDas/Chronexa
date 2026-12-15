// Activity history of one employee record: audit entries whose entity is that
// employee (changes made to the record, invitations, role and status). Not
// a history of everything the employee did; that is a later phase.
// Gated by employees.view_activity ("own" = your own record) and by the
// employee being visible within the viewer's employees.view scope.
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
import { maskAuditPayload } from "../audit/service";
import { findEmployeeInScope } from "./repository";
import { activityListSchema } from "./validation";

export const ACTIVITY_PAGE_SIZE = 25;

export interface ActivityEntry {
  id: string;
  occurredAt: Date;
  action: string;
  actorUserId: string | null;
  actorName: string | null;
  actorType: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export async function listEmployeeActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  rows: ActivityEntry[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const activityGrant = authorize(actor, "employees.view_activity", registry);
  const viewGrant = authorize(actor, "employees.view", registry);
  const { employeeUserId, page } = parseInput(activityListSchema, input);
  if (activityGrant.scope === "own" && employeeUserId !== actor.userId) {
    throw notFound("Employee not found.");
  }
  const target = await findEmployeeInScope(
    db,
    actor,
    viewGrant,
    employeeUserId,
    registry,
  );
  if (!target) throw notFound("Employee not found.");

  const where = and(
    eq(auditLog.entityType, "employee"),
    eq(auditLog.entityId, employeeUserId),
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
    .limit(ACTIVITY_PAGE_SIZE)
    .offset((page - 1) * ACTIVITY_PAGE_SIZE);

  return {
    rows: rows.map(({ entry, actorName }) => ({
      id: entry.id,
      occurredAt: entry.occurredAt,
      action: entry.action,
      actorUserId: entry.actorUserId,
      actorName: actorName ?? null,
      actorType: entry.actorType,
      before: maskAuditPayload(
        actor,
        "employee",
        entry.before ?? null,
        registry,
      ),
      after: maskAuditPayload(actor, "employee", entry.after ?? null, registry),
    })),
    total: Number(total),
    page,
    pageSize: ACTIVITY_PAGE_SIZE,
  };
}
