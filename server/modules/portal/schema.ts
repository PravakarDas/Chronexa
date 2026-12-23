// Client portal foundation (Module 13): portal identities, their access to
// client companies, magic-link tokens, sessions and rate-limit counters.
// Fully separate from staff: no reference to employees, roles or Better Auth
// accounts. `granted_by` (the employee who granted access) is the only link
// to `user`. The same email may also belong to a staff account; nothing
// joins the two.
//
// Database rules (migration 0016, docs/DATABASE.md):
// - Only SHA-256 hashes of login and session tokens are stored.
// - Tokens and sessions last at most 60 minutes and are never re-keyed,
//   extended or reopened (guard triggers).
// - Identities and access records are never deleted. Regranting reuses the
//   access record; its history is in the audit log.
// - While a client is archived, access can only be deactivated or removed.
//
// Lock order: module settings → client → portal_access → portal_identity (id
// order) → tokens and sessions.
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "../../../db/schema";
import { client, clientContact } from "../clients/schema";

export const portalAccessStatus = pgEnum("portal_access_status", [
  "active",
  "inactive",
  "removed",
]);
export type PortalAccessStatus = (typeof portalAccessStatus.enumValues)[number];

export const portalEmailStatus = pgEnum("portal_email_status", [
  "pending",
  "sent",
  "failed",
]);
export type PortalEmailStatus = (typeof portalEmailStatus.enumValues)[number];

const createdAt = timestamp("created_at", { withTimezone: true })
  .defaultNow()
  .notNull();
const updatedAt = timestamp("updated_at", { withTimezone: true })
  .defaultNow()
  .notNull();

export const portalIdentity = pgTable(
  "portal_identity",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Same normalisation as client_contact.email. Never changes.
    email: varchar("email", { length: 254 }).notNull().unique(),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    createdAt,
    updatedAt,
  },
  (t) => [
    check(
      "portal_identity_email_normalised_ck",
      sql`${t.email} = lower(trim(${t.email})) and ${t.email} ~ '^[^[:space:]@]+@[^[:space:]@]+$'`,
    ),
  ],
);

export const portalAccess = pgTable(
  "portal_access",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identityId: uuid("identity_id")
      .notNull()
      .references(() => portalIdentity.id, { onDelete: "restrict" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => client.id, { onDelete: "restrict" }),
    // Optional origin of the grant. A contact of the same client (composite
    // foreign key); it grants nothing by itself.
    clientContactId: uuid("client_contact_id"),
    status: portalAccessStatus("status").default("active").notNull(),
    grantedBy: uuid("granted_by").references(() => user.id, {
      onDelete: "set null",
    }),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Last successful activation email; kept when a later resend fails.
    activationEmailSentAt: timestamp("activation_email_sent_at", {
      withTimezone: true,
    }),
    activationEmailStatus: portalEmailStatus("activation_email_status")
      .default("pending")
      .notNull(),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    version: integer("version").default(1).notNull(),
    updatedAt,
  },
  (t) => [
    unique("portal_access_identity_client_uq").on(t.identityId, t.clientId),
    foreignKey({
      name: "portal_access_contact_fk",
      columns: [t.clientId, t.clientContactId],
      foreignColumns: [clientContact.clientId, clientContact.id],
    }).onDelete("restrict"),
    index("portal_access_client_status_idx").on(t.clientId, t.status),
    // A removed record may keep the time of an earlier deactivation.
    check(
      "portal_access_status_times_ck",
      sql`(${t.status} = 'removed') = (${t.removedAt} is not null)
      and (${t.status} <> 'active' or ${t.deactivatedAt} is null)
      and (${t.status} <> 'inactive' or ${t.deactivatedAt} is not null)`,
    ),
    check(
      "portal_access_email_sent_ck",
      sql`${t.activationEmailStatus} <> 'sent' or ${t.activationEmailSentAt} is not null`,
    ),
    check("portal_access_version_ck", sql`${t.version} >= 1`),
  ],
);

export const portalLoginToken = pgTable(
  "portal_login_token",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identityId: uuid("identity_id")
      .notNull()
      .references(() => portalIdentity.id, { onDelete: "restrict" }),
    // SHA-256 of the raw token, which is never stored or logged.
    tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
    createdAt,
    // Compute from the database clock (now() + interval), like created_at.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    // Index predicates cannot use now(): an expired unused token still
    // counts as open, so issuing a link first revokes the previous one.
    uniqueIndex("portal_login_token_open_uq")
      .on(t.identityId)
      .where(sql`${t.consumedAt} is null and ${t.revokedAt} is null`),
    index("portal_login_token_expires_idx").on(t.expiresAt),
    check(
      "portal_login_token_hash_format_ck",
      sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "portal_login_token_expiry_ck",
      sql`${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '60 minutes'`,
    ),
    check(
      "portal_login_token_consumed_ck",
      sql`${t.consumedAt} is null or (${t.revokedAt} is null and ${t.consumedAt} < ${t.expiresAt})`,
    ),
  ],
);

export const portalSession = pgTable(
  "portal_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identityId: uuid("identity_id")
      .notNull()
      .references(() => portalIdentity.id, { onDelete: "restrict" }),
    // SHA-256 of the raw cookie token, which is never stored or logged.
    tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
    createdAt,
    // Compute from the database clock (now() + interval), like created_at.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("portal_session_identity_idx").on(t.identityId),
    index("portal_session_expires_idx").on(t.expiresAt),
    check(
      "portal_session_hash_format_ck",
      sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "portal_session_expiry_ck",
      sql`${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '60 minutes'`,
    ),
  ],
);

/**
 * Portal rate-limit counters. Separate from Better Auth's `rate_limit`,
 * which deletes rows after its own (shorter) windows. Expired rows hold no
 * history and may be deleted at any time.
 */
export const portalRateLimit = pgTable(
  "portal_rate_limit",
  {
    // Never a plain email address: email-based keys hold an HMAC.
    key: varchar("key", { length: 200 }).primaryKey(),
    count: integer("count").notNull(),
    windowStartedAt: timestamp("window_started_at", {
      withTimezone: true,
    }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("portal_rate_limit_expires_idx").on(t.expiresAt),
    check(
      "portal_rate_limit_key_ck",
      sql`length(trim(${t.key})) > 0 and position('@' in ${t.key}) = 0`,
    ),
    check("portal_rate_limit_count_ck", sql`${t.count} >= 1`),
    check(
      "portal_rate_limit_window_ck",
      sql`${t.expiresAt} > ${t.windowStartedAt}`,
    ),
  ],
);
