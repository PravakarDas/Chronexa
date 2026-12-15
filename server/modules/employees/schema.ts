// Staff invitations. The raw token is never stored: only its SHA-256 hash.
// Rows are never deleted (runtime role has no DELETE); they are consumed or
// revoked. At most one open (neither consumed nor revoked) invitation exists
// per employee. Every send (first or resend) creates a new row with a new
// token, so rows created in the last hour count the send attempts.
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  index,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "../../../db/schema";
import { employee } from "../access/schema";

export const employeeInvitation = pgTable(
  "employee_invitation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    employeeUserId: uuid("employee_user_id")
      .notNull()
      .references(() => employee.userId, { onDelete: "restrict" }),
    // Address the invitation was sent to (snapshot of the work email).
    email: varchar("email", { length: 255 }).notNull(),
    // Lower-case hex SHA-256 of the token.
    tokenHash: char("token_hash", { length: 64 }).notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Delivery bookkeeping (no message content is stored).
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    lastSendFailed: boolean("last_send_failed").default(false).notNull(),
  },
  (t) => [
    uniqueIndex("employee_invitation_open_uq")
      .on(t.employeeUserId)
      .where(sql`${t.consumedAt} is null and ${t.revokedAt} is null`),
    index("employee_invitation_employee_idx").on(t.employeeUserId, t.createdAt),
    check(
      "employee_invitation_closed_once_ck",
      sql`${t.consumedAt} is null or ${t.revokedAt} is null`,
    ),
    check(
      "employee_invitation_expiry_ck",
      sql`${t.expiresAt} > ${t.createdAt}`,
    ),
    check(
      "employee_invitation_hash_format_ck",
      sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);
