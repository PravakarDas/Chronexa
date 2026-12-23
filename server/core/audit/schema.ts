// Append-only audit log. A database trigger (migration 0001) rejects UPDATE
// and DELETE. No foreign key to `user`, so history survives account changes.
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  index,
  jsonb,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export type AuditActorType = "employee" | "system" | "portal";

export interface AuditContext {
  via?: string;
  ip?: string;
  userAgent?: string;
  requestId?: string;
  [key: string]: unknown;
}

export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    actorUserId: uuid("actor_user_id"),
    actorType: varchar("actor_type", { length: 20 })
      .$type<AuditActorType>()
      .notNull(),
    action: varchar("action", { length: 100 }).notNull(),
    entityType: varchar("entity_type", { length: 50 }).notNull(),
    entityId: varchar("entity_id", { length: 100 }),
    before: jsonb("before").$type<Record<string, unknown> | null>(),
    after: jsonb("after").$type<Record<string, unknown> | null>(),
    context: jsonb("context")
      .$type<AuditContext>()
      .default(sql`'{}'::jsonb`),
  },
  (t) => [
    index("audit_log_entity_idx").on(t.entityType, t.entityId, t.occurredAt),
    index("audit_log_actor_idx").on(t.actorUserId, t.occurredAt),
    index("audit_log_occurred_idx").on(t.occurredAt),
  ],
);
