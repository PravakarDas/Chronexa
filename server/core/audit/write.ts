// Writes one audit entry. Call it inside the same transaction as the change
// it records, so a failed audit write rolls the change back.
// No "server-only" import: the CLI bootstrap script also uses it.
import type { DbExecutor } from "../../../db";
import { redact } from "./redact";
import { type AuditActorType, type AuditContext, auditLog } from "./schema";

export interface AuditEntryInput {
  actorUserId: string | null;
  actorType: AuditActorType;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  context?: AuditContext;
}

export async function writeAudit(
  tx: DbExecutor,
  entry: AuditEntryInput,
): Promise<void> {
  await tx.insert(auditLog).values({
    actorUserId: entry.actorUserId,
    actorType: entry.actorType,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ?? null,
    before: entry.before ? redact(entry.before) : null,
    after: entry.after ? redact(entry.after) : null,
    context: redact(entry.context ?? {}),
  });
}
