// Reading and exporting the audit log. "own" = entries for actions the
// signed-in employee performed; "all" = every entry. Sensitive fields of the
// audited entity are masked with the viewer's field permissions.
import "server-only";
import {
  type SQL,
  and,
  count,
  desc,
  eq,
  gte,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { type Grant, authorize, grantOf } from "@/server/core/authz/authorize";
import { maskFields } from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";

export const AUDIT_PAGE_SIZE = 50;
export const AUDIT_EXPORT_LIMIT = 10_000;

const filterSchema = z.object({
  action: z
    .string()
    .regex(/^[a-z_.]{1,100}$/)
    .optional(),
  entityType: z
    .string()
    .regex(/^[a-z_]{1,50}$/)
    .optional(),
  entityId: z.string().max(100).optional(),
  actorUserId: z.string().uuid().optional(),
  /** Role history: the role itself plus assignments to or from it. */
  relatedRoleId: z.string().uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
});
export type AuditFilters = z.input<typeof filterSchema>;

export interface AuditEntryView {
  id: string;
  occurredAt: Date;
  actorUserId: string | null;
  actorName: string | null;
  actorType: string;
  action: string;
  entityType: string;
  entityId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  context: Record<string, unknown> | null;
}

/**
 * Record scope of the audited entities. A module can declare that entries
 * about its records (for example clients) are visible only for records the
 * viewer can see through one of its scoped actions. Without that action, or
 * with the module disabled, such entries are hidden. audit.view alone never
 * reveals records outside the owning module's scope.
 */
export function entityScopeWhere(
  actor: Actor,
  registry: Registry,
): SQL | undefined {
  const parts: SQL[] = [];
  for (const m of registry.modules.values()) {
    for (const [entityType, def] of Object.entries(m.auditRecordScope ?? {})) {
      const g = grantOf(actor, `${m.key}.${def.action}`, registry);
      if (!g) {
        parts.push(ne(auditLog.entityType, entityType));
        continue;
      }
      const cond = scopeWhere(actor, g, registry);
      if (cond === undefined) continue; // "all": every record of this type
      parts.push(
        or(
          ne(auditLog.entityType, entityType),
          sql`${auditLog.entityId} in (${def.recordIds(cond)})`,
        )!,
      );
    }
  }
  return parts.length ? and(...parts) : undefined;
}

function buildWhere(
  actor: Actor,
  grant: Grant,
  f: z.output<typeof filterSchema>,
  registry: Registry,
) {
  const c: (SQL | undefined)[] = [
    scopeWhere(actor, grant, registry),
    entityScopeWhere(actor, registry),
  ];
  if (f.action) c.push(eq(auditLog.action, f.action));
  if (f.entityType) c.push(eq(auditLog.entityType, f.entityType));
  if (f.entityId) c.push(eq(auditLog.entityId, f.entityId));
  if (f.actorUserId) c.push(eq(auditLog.actorUserId, f.actorUserId));
  if (f.from) c.push(gte(auditLog.occurredAt, f.from));
  if (f.to) c.push(lte(auditLog.occurredAt, f.to));
  if (f.relatedRoleId) {
    c.push(
      or(
        and(
          eq(auditLog.entityType, "role"),
          eq(auditLog.entityId, f.relatedRoleId),
        ),
        and(
          eq(auditLog.action, "employee.role_assigned"),
          or(
            sql`${auditLog.before}->>'roleId' = ${f.relatedRoleId}`,
            sql`${auditLog.after}->>'roleId' = ${f.relatedRoleId}`,
          ),
        ),
      ),
    );
  }
  return and(...c.filter((x): x is SQL => x !== undefined));
}

/** Masks an audit payload with the viewer's field permissions. */
export function maskAuditPayload(
  actor: Actor,
  entityType: string,
  payload: Record<string, unknown> | null,
  registry: Registry,
) {
  if (!payload) return payload;
  const m = registry.moduleForEntityType(entityType);
  return m?.fields
    ? (maskFields(actor, m.key, payload, registry) as Record<string, unknown>)
    : payload;
}

async function query(
  actor: Actor,
  grant: Grant,
  f: z.output<typeof filterSchema>,
  limit: number,
  offset: number,
  registry: Registry,
): Promise<AuditEntryView[]> {
  const rows = await db
    .select({ entry: auditLog, actorName: user.name })
    .from(auditLog)
    .leftJoin(user, eq(user.id, auditLog.actorUserId))
    .where(buildWhere(actor, grant, f, registry))
    .orderBy(desc(auditLog.occurredAt), desc(auditLog.id))
    .limit(limit)
    .offset(offset);
  return rows.map(({ entry, actorName }) => ({
    id: entry.id,
    occurredAt: entry.occurredAt,
    actorUserId: entry.actorUserId,
    actorName: actorName ?? null,
    actorType: entry.actorType,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    before: maskAuditPayload(
      actor,
      entry.entityType,
      entry.before ?? null,
      registry,
    ),
    after: maskAuditPayload(
      actor,
      entry.entityType,
      entry.after ?? null,
      registry,
    ),
    context: (entry.context as Record<string, unknown> | null) ?? null,
  }));
}

export async function listAuditEntries(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  rows: AuditEntryView[];
  total: number;
  page: number;
  pageSize: number;
  scope: string | null;
}> {
  const grant = authorize(actor, "audit.view", registry);
  const f = parseInput(filterSchema, input);
  const [{ total }] = await db
    .select({ total: count() })
    .from(auditLog)
    .where(buildWhere(actor, grant, f, registry));
  const rows = await query(
    actor,
    grant,
    f,
    AUDIT_PAGE_SIZE,
    (f.page - 1) * AUDIT_PAGE_SIZE,
    registry,
  );
  return {
    rows,
    total: Number(total),
    page: f.page,
    pageSize: AUDIT_PAGE_SIZE,
    scope: grant.scope,
  };
}

/** Neutralises spreadsheet formula injection and quotes CSV cells. */
export function csvCell(value: unknown): string {
  let s =
    value === null || value === undefined
      ? ""
      : value instanceof Date
        ? value.toISOString()
        : typeof value === "object"
          ? JSON.stringify(value)
          : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export async function exportAuditCsv(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  filename: string;
  csv: string;
  rowCount: number;
  truncated: boolean;
}> {
  const grant = authorize(actor, "audit.export", registry);
  const f = parseInput(filterSchema, input);
  const rows = await query(
    actor,
    grant,
    f,
    AUDIT_EXPORT_LIMIT + 1,
    0,
    registry,
  );
  const truncated = rows.length > AUDIT_EXPORT_LIMIT;
  const out = rows.slice(0, AUDIT_EXPORT_LIMIT);

  const header = [
    "occurred_at_utc",
    "actor_name",
    "actor_user_id",
    "actor_type",
    "action",
    "entity_type",
    "entity_id",
    "before",
    "after",
    "ip",
  ];
  const lines = [header.map(csvCell).join(",")];
  for (const r of out) {
    lines.push(
      [
        r.occurredAt,
        r.actorName,
        r.actorUserId,
        r.actorType,
        r.action,
        r.entityType,
        r.entityId,
        r.before,
        r.after,
        r.context?.ip,
      ]
        .map(csvCell)
        .join(","),
    );
  }

  // Exports are themselves audited.
  const { page: _page, ...filters } = f;
  void _page;
  await writeAudit(db, {
    actorUserId: actor.userId,
    actorType: "employee",
    action: "audit.exported",
    entityType: "audit",
    entityId: null,
    after: { filters, rowCount: out.length, truncated, scope: grant.scope },
    context: auditContext(actor),
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return {
    filename: `chronexa-audit-${stamp}.csv`,
    csv: lines.join("\r\n") + "\r\n",
    rowCount: out.length,
    truncated,
  };
}
