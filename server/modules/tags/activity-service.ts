// Activity history of one tag, commissions included: tags.view AND
// tags.view_activity must each cover the tag. Payloads pass through the
// field masking and the registry redaction, like every activity tab.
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
import { TAG_ACTIVITY_PAGE_SIZE } from "./constants";
import { TAG_NOT_FOUND, findTagInScope } from "./repository";
import { tagActivitySchema } from "./validation";

export async function listTagActivity(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const view = authorize(actor, "tags.view", registry);
  const activity = authorize(actor, "tags.view_activity", registry);
  const f = parseInput(tagActivitySchema, input);
  for (const grant of [view, activity]) {
    if (!(await findTagInScope(db, actor, grant, f.tagId, registry))) {
      throw notFound(TAG_NOT_FOUND);
    }
  }
  const where = and(
    eq(auditLog.entityType, "tag"),
    eq(auditLog.entityId, f.tagId),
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
    .limit(TAG_ACTIVITY_PAGE_SIZE)
    .offset((f.page - 1) * TAG_ACTIVITY_PAGE_SIZE);
  const entries = await redactAuditPayloads(
    actor,
    rows.map(({ entry: e, actorName }) => ({
      id: e.id,
      occurredAt: e.occurredAt,
      action: e.action,
      actorName: actorName ?? null,
      actorType: e.actorType,
      entityType: e.entityType,
      before: maskAuditPayload(actor, "tag", e.before ?? null, registry),
      after: maskAuditPayload(actor, "tag", e.after ?? null, registry),
    })),
    registry,
  );
  return {
    rows: entries,
    total: Number(total),
    page: f.page,
    pageSize: TAG_ACTIVITY_PAGE_SIZE,
  };
}
