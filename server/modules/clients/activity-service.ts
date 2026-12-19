// Activity history of one client: audit entries whose entity is that client
// (profile changes, status, archive, owner and every contact event). Gated by
// clients.view_activity and by the client being inside BOTH the actor's
// clients.view and clients.view_activity scopes. Payloads are masked with the
// actor's field permissions (contact details); internal-note text is never
// stored in the audit log in the first place.
import "server-only";
import { and, count, desc, eq, like } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { maskAuditPayload } from "../audit/service";
import { findClientInScope } from "./repository";
import { activityListSchema } from "./validation";

export const CLIENT_ACTIVITY_PAGE_SIZE = 25;

export interface ClientActivityEntry {
  id: string;
  occurredAt: Date;
  action: string;
  actorUserId: string | null;
  actorName: string | null;
  actorType: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export async function listClientActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  rows: ClientActivityEntry[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const activityGrant = authorize(actor, "clients.view_activity", registry);
  const viewGrant = authorize(actor, "clients.view", registry);
  const { clientId, page, portalOnly } = parseInput(activityListSchema, input);
  const inView = await findClientInScope(
    db,
    actor,
    viewGrant,
    clientId,
    registry,
  );
  const inActivity =
    inView &&
    (await findClientInScope(db, actor, activityGrant, clientId, registry));
  if (!inView || !inActivity) throw notFound("Client not found.");

  const where = and(
    eq(auditLog.entityType, "client"),
    eq(auditLog.entityId, clientId),
    portalOnly ? like(auditLog.action, "client.portal%") : undefined,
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
    .limit(CLIENT_ACTIVITY_PAGE_SIZE)
    .offset((page - 1) * CLIENT_ACTIVITY_PAGE_SIZE);

  return {
    rows: rows.map(({ entry, actorName }) => ({
      id: entry.id,
      occurredAt: entry.occurredAt,
      action: entry.action,
      actorUserId: entry.actorUserId,
      actorName: actorName ?? null,
      actorType: entry.actorType,
      before: maskAuditPayload(actor, "client", entry.before ?? null, registry),
      after: maskAuditPayload(actor, "client", entry.after ?? null, registry),
    })),
    total: Number(total),
    page,
    pageSize: CLIENT_ACTIVITY_PAGE_SIZE,
  };
}
