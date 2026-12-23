// Magic-link sign-in to the client portal.
//
// requestLoginLink: limits → issue (one transaction) → commit → email.
// consumeLoginToken: one transaction that uses the link, creates the session
// and audits the login; if any part fails, the link stays usable.
//
// Both lock module settings → clients → access → identity
// (server/modules/portal/schema.ts) and check eligibility again under those
// locks, so neither can slip past a revocation. No lock is held while mail is
// sent. Raw tokens exist only in the email and in the reply's cookie: never
// store, log, audit or return one anywhere else.
import "server-only";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { type Transaction, db } from "@/db";
import type { AuditContext } from "@/server/core/audit/schema";
import { writeAudit } from "@/server/core/audit/write";
import { sendMail } from "@/server/core/mail/send";
import { fragmentLink, portalLoginEmail } from "@/server/core/mail/templates";
import { moduleSetting } from "../access/schema";
import { client } from "../clients/schema";
import {
  generateInvitationToken as generateToken,
  hashInvitationToken as hashToken,
} from "../employees/tokens";
import { PORTAL_PATH } from "./grant-service";
import { consumePortalRateLimit, portalRateKey } from "./rate-limit";
import { revokeOpenLinks } from "./revocation";
import {
  portalAccess,
  portalIdentity,
  portalLoginToken,
  portalRateLimit,
  portalSession,
} from "./schema";
import {
  PORTAL_TOKEN_RE,
  PORTAL_TTL_MINUTES,
  type PortalCompany,
  eligibleCompanies,
  portalModuleEnabled,
} from "./session-service";

const ttlFromNow = () =>
  sql`now() + make_interval(mins => ${PORTAL_TTL_MINUTES})`;

/** Per email address, counted for unknown addresses as well. */
export const EMAIL_RULES = [
  { name: "login-email-15m", windowSeconds: 15 * 60, max: 3 },
  { name: "login-email-1h", windowSeconds: 60 * 60, max: 5 },
] as const;

/** Owner decision: tokens and sessions are kept this long after they expire. */
const RETENTION_DAYS = 30;
const CLEANUP_BATCH = 500;

/**
 * Takes every lock a login needs and returns the companies the identity may
 * open, or null when it may not sign in. Each value is read in a statement
 * after its lock: a statement that waited does not see rows added meanwhile.
 */
async function lockForLogin(
  tx: Transaction,
  identityId: string,
): Promise<PortalCompany[] | null> {
  await tx
    .select({ key: moduleSetting.moduleKey })
    .from(moduleSetting)
    .for("share");
  if (!(await portalModuleEnabled(tx))) return null;
  const active = and(
    eq(portalAccess.identityId, identityId),
    eq(portalAccess.status, "active"),
  );
  await tx
    .select({ id: client.id })
    .from(client)
    .where(
      inArray(
        client.id,
        tx
          .select({ id: portalAccess.clientId })
          .from(portalAccess)
          .where(active),
      ),
    )
    .orderBy(client.id)
    .for("share", { of: client });
  await tx
    .select({ id: portalAccess.id })
    .from(portalAccess)
    .where(active)
    .orderBy(portalAccess.id)
    .for("share");
  await tx
    .select({ id: portalIdentity.id })
    .from(portalIdentity)
    .where(eq(portalIdentity.id, identityId))
    .for("update");
  const companies = await eligibleCompanies(tx, identityId);
  return companies.length > 0 ? companies : null;
}

/**
 * Emails a login link if this (normalised) address may sign in. Returns
 * nothing and reveals nothing: the caller answers the same way every time,
 * before this runs.
 */
export async function requestLoginLink(
  email: string,
  context: AuditContext,
): Promise<void> {
  for (const rule of EMAIL_RULES) {
    if (
      !(await consumePortalRateLimit(db, portalRateKey(rule.name, email), rule))
    )
      return;
  }
  const [known] = await db
    .select({ id: portalIdentity.id })
    .from(portalIdentity)
    .where(eq(portalIdentity.email, email));
  if (!known) return;

  const { token, hash } = generateToken();
  const tokenId = await db.transaction(async (tx) => {
    if (!(await lockForLogin(tx, known.id))) return null;
    await revokeOpenLinks(tx, eq(portalLoginToken.identityId, known.id));
    const [row] = await tx
      .insert(portalLoginToken)
      .values({
        identityId: known.id,
        tokenHash: hash,
        expiresAt: ttlFromNow(),
      })
      .returning({ id: portalLoginToken.id });
    await writeAudit(tx, {
      // Anyone can type an address, so this is not the client's own action.
      actorUserId: null,
      actorType: "system",
      action: "portal.login_link_issued",
      entityType: "portal_identity",
      entityId: known.id,
      context,
    });
    return row.id;
  });
  if (!tokenId) return;

  const sent = await sendMail(
    portalLoginEmail({
      to: email,
      link: fragmentLink(`${PORTAL_PATH}/verify`, token),
      expiresInMinutes: PORTAL_TTL_MINUTES,
    }),
  );
  if (sent.ok) return;
  await db.transaction(async (tx) => {
    // By id: a newer link issued meanwhile is not touched.
    await revokeOpenLinks(tx, eq(portalLoginToken.id, tokenId));
    await writeAudit(tx, {
      actorUserId: null,
      actorType: "system",
      action: "portal.login_email_failed",
      entityType: "portal_identity",
      entityId: known.id,
      after: { reason: sent.reason },
      context,
    });
  });
}

/**
 * Uses a login link. Returns the new session's raw token for the cookie, or
 * null for every link that cannot be used, without saying why.
 */
export async function consumeLoginToken(
  raw: unknown,
  context: AuditContext,
): Promise<{ sessionToken: string; companies: PortalCompany[] } | null> {
  if (typeof raw !== "string" || !PORTAL_TOKEN_RE.test(raw)) return null;
  const tokenHash = hashToken(raw);
  const [found] = await db
    .select({ identityId: portalLoginToken.identityId })
    .from(portalLoginToken)
    .where(eq(portalLoginToken.tokenHash, tokenHash));
  if (!found) return null;

  const session = generateToken();
  return db.transaction(async (tx) => {
    const companies = await lockForLogin(tx, found.identityId);
    if (!companies) return null;
    // statement_timestamp(): this transaction may have waited for its locks.
    const used = await tx
      .update(portalLoginToken)
      .set({ consumedAt: sql`statement_timestamp()` })
      .where(
        and(
          eq(portalLoginToken.tokenHash, tokenHash),
          isNull(portalLoginToken.consumedAt),
          isNull(portalLoginToken.revokedAt),
          gt(portalLoginToken.expiresAt, sql`statement_timestamp()`),
        ),
      )
      .returning({ id: portalLoginToken.id });
    if (used.length === 0) return null;
    await tx.insert(portalSession).values({
      identityId: found.identityId,
      tokenHash: session.hash,
      expiresAt: ttlFromNow(),
    });
    await tx
      .update(portalIdentity)
      .set({
        emailVerifiedAt: sql`coalesce(${portalIdentity.emailVerifiedAt}, now())`,
        lastLoginAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(eq(portalIdentity.id, found.identityId));
    await writeAudit(tx, {
      actorUserId: null,
      actorType: "portal",
      action: "portal.login",
      entityType: "portal_identity",
      entityId: found.identityId,
      context,
    });
    return { sessionToken: session.token, companies };
  });
}

/**
 * Deletes ended rate-limit windows and long-expired tokens and sessions, a
 * batch at a time. Nothing unexpired is touched; identities, access and the
 * audit log are never deleted. Skips locked rows, so it never waits.
 */
export async function cleanUpPortalLogins(): Promise<void> {
  await db.execute(sql`
    delete from ${portalRateLimit} where key in (
      select key from ${portalRateLimit} where expires_at < now()
      limit ${CLEANUP_BATCH} for update skip locked)`);
  for (const table of [portalLoginToken, portalSession]) {
    await db.execute(sql`
      delete from ${table} where id in (
        select id from ${table}
        where expires_at < now() - make_interval(days => ${RETENTION_DAYS})
        limit ${CLEANUP_BATCH} for update skip locked)`);
  }
}
