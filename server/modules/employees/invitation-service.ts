// Staff invitations: issue, deliver, resend, revoke, verify and accept.
//
// Token handling rules (docs/SECURITY.md, "Staff invitations"):
// - the raw token exists only in memory and in the email; the database holds
//   its SHA-256 hash;
// - tokens, hashes and links never appear in audit payloads, logs, errors or
//   return values;
// - every send creates a new token and revokes the previous one; at most
//   MAX_SENDS_PER_HOUR sends per employee per hour (first send included);
// - acceptance consumes the token with one conditional UPDATE, so of two
//   concurrent requests exactly one succeeds.
import "server-only";
import { and, eq, gt, isNull } from "drizzle-orm";
import { db, type DbExecutor } from "@/db";
import { account, user } from "@/db/schema";
import { hashPassword } from "better-auth/crypto";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import {
  AppError,
  conflict,
  forbidden,
  notFound,
  rateLimited,
} from "@/server/core/authz/errors";
import type { AuditContext } from "@/server/core/audit/schema";
import { invitationTtlHours } from "@/server/core/mail/config";
import { sendMail } from "@/server/core/mail/send";
import {
  fragmentLink,
  staffInvitationEmail,
} from "@/server/core/mail/templates";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  auditContext,
  parseInput,
  translateDbError,
} from "@/server/core/service-utils";
import { employee } from "../access/schema";
import {
  assertRoleWithinActor,
  findEmployeeInScope,
  findOpenInvitation,
  hasCredentialAccount,
  recentInvitationCount,
  revokeOpenInvitation,
} from "./repository";
import { employeeInvitation } from "./schema";
import { generateInvitationToken, hashInvitationToken } from "./tokens";
import { acceptInvitationSchema, employeeRefSchema } from "./validation";

export const MAX_SENDS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
export const INVITE_PATH = "/invite";

/** What a caller may know about a freshly issued invitation (no token). */
export interface IssuedInvitation {
  invitationId: string;
  expiresAt: Date;
}

/** Internal: the token travels only from issue to delivery. */
interface PendingDelivery extends IssuedInvitation {
  token: string;
  to: string;
  name: string;
}

/**
 * Creates a new invitation (call inside the transaction that locked the
 * employee row). Enforces the per-employee send limit.
 */
export async function issueInvitation(
  tx: DbExecutor,
  input: {
    employeeUserId: string;
    email: string;
    name: string;
    createdBy: string;
  },
): Promise<PendingDelivery> {
  const recent = await recentInvitationCount(tx, input.employeeUserId, HOUR_MS);
  if (recent >= MAX_SENDS_PER_HOUR) {
    throw rateLimited(
      `An invitation can be sent at most ${MAX_SENDS_PER_HOUR} times per hour. Try again later.`,
    );
  }
  const { token, hash } = generateInvitationToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + invitationTtlHours() * HOUR_MS);
  const [row] = await tx
    .insert(employeeInvitation)
    .values({
      employeeUserId: input.employeeUserId,
      email: input.email,
      tokenHash: hash,
      expiresAt,
      createdBy: input.createdBy,
      createdAt: now,
    })
    .returning({ id: employeeInvitation.id });
  return {
    invitationId: row.id,
    expiresAt,
    token,
    to: input.email,
    name: input.name,
  };
}

/**
 * Sends the invitation email after the issuing transaction has committed and
 * records the outcome. Returns whether the email was accepted for delivery.
 */
export async function deliverInvitation(
  pending: PendingDelivery,
  employeeUserId: string,
  actorUserId: string,
  context: AuditContext,
): Promise<boolean> {
  const hours = Math.max(
    1,
    Math.round((pending.expiresAt.getTime() - Date.now()) / HOUR_MS),
  );
  const result = await sendMail(
    staffInvitationEmail({
      to: pending.to,
      name: pending.name,
      link: fragmentLink(INVITE_PATH, pending.token),
      expiresInHours: hours,
    }),
  );
  await db.transaction(async (tx) => {
    await tx
      .update(employeeInvitation)
      .set({
        lastSentAt: result.ok ? new Date() : undefined,
        lastSendFailed: !result.ok,
      })
      .where(eq(employeeInvitation.id, pending.invitationId));
    await writeAudit(tx, {
      actorUserId,
      actorType: "employee",
      action: result.ok
        ? "employee.invitation_sent"
        : "employee.invitation_send_failed",
      entityType: "employee",
      entityId: employeeUserId,
      after: {
        invitationId: pending.invitationId,
        expiresAt: pending.expiresAt,
        ...(result.ok ? {} : { reason: result.reason }),
      },
      context,
    });
  });
  return result.ok;
}

/** Shared checks before an actor sends or cancels an invitation. */
async function lockInvitee(
  tx: DbExecutor,
  actor: Actor,
  employeeUserId: string,
  registry: Registry,
) {
  const me = await lockActor(tx, actor, registry);
  authorize(me, "employees.invite", registry);
  const viewGrant = authorize(me, "employees.view", registry);
  const target = await findEmployeeInScope(
    tx,
    me,
    viewGrant,
    employeeUserId,
    registry,
    true,
  );
  if (!target) throw notFound("Employee not found.");
  if (target.isProtected || target.userId === me.userId) {
    throw forbidden("You cannot send an invitation to this account.");
  }
  if (target.status !== "invited") {
    throw conflict(
      target.status === "active"
        ? "This employee has already accepted their invitation."
        : "Activate this employee before sending an invitation.",
    );
  }
  if (await hasCredentialAccount(tx, target.userId)) {
    throw conflict("This employee already has a password.");
  }
  await assertRoleWithinActor(
    tx,
    me,
    target.roleId,
    registry,
    "This employee's role has permissions you do not hold, so you cannot invite them.",
  );
  return { me, target };
}

/** Revokes any open invitation and sends a new one (new token). */
export async function resendInvitation(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ sent: boolean; expiresAt: Date }> {
  authorize(actor, "employees.invite", registry);
  const { employeeUserId } = parseInput(employeeRefSchema, input);
  let pending: PendingDelivery;
  try {
    pending = await db.transaction(async (tx) => {
      const { target } = await lockInvitee(tx, actor, employeeUserId, registry);
      const replaced = await revokeOpenInvitation(
        tx,
        target.userId,
        actor.userId,
      );
      const issued = await issueInvitation(tx, {
        employeeUserId: target.userId,
        email: target.email,
        name: target.name,
        createdBy: actor.userId,
      });
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "employee.invitation_resent",
        entityType: "employee",
        entityId: target.userId,
        before: replaced ? { invitationId: replaced.id } : null,
        after: {
          invitationId: issued.invitationId,
          expiresAt: issued.expiresAt,
        },
        context: auditContext(actor),
      });
      return issued;
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    translateDbError(e);
  }
  const sent = await deliverInvitation(
    pending,
    employeeUserId,
    actor.userId,
    auditContext(actor),
  );
  return { sent, expiresAt: pending.expiresAt };
}

/** Cancels the open invitation. The employee stays "invited" until resent. */
export async function revokeInvitation(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ revoked: boolean }> {
  authorize(actor, "employees.invite", registry);
  const { employeeUserId } = parseInput(employeeRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { target } = await lockInvitee(tx, actor, employeeUserId, registry);
      const revoked = await revokeOpenInvitation(
        tx,
        target.userId,
        actor.userId,
      );
      if (!revoked) return { revoked: false };
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "employee.invitation_revoked",
        entityType: "employee",
        entityId: target.userId,
        before: { invitationId: revoked.id },
        after: { reason: "cancelled" },
        context: auditContext(actor),
      });
      return { revoked: true };
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    translateDbError(e);
  }
}

/** Masks an address for display to someone holding only the token. */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  const head = local.slice(0, 1);
  return `${head}${"*".repeat(Math.max(2, Math.min(6, local.length - 1)))}@${domain}`;
}

export type InvitationPreview = { name: string; email: string } | null;

/**
 * Public: what the invite page may show for a token. Null for any invalid,
 * expired, used or revoked token (no distinction is revealed).
 */
export async function previewInvitation(
  token: unknown,
): Promise<InvitationPreview> {
  const parsed = acceptInvitationSchema.shape.token.safeParse(token);
  if (!parsed.success) return null;
  const [row] = await db
    .select({ name: user.name, email: user.email })
    .from(employeeInvitation)
    .innerJoin(employee, eq(employee.userId, employeeInvitation.employeeUserId))
    .innerJoin(user, eq(user.id, employee.userId))
    .where(
      and(
        eq(employeeInvitation.tokenHash, hashInvitationToken(parsed.data)),
        isNull(employeeInvitation.consumedAt),
        isNull(employeeInvitation.revokedAt),
        gt(employeeInvitation.expiresAt, new Date()),
        eq(employee.status, "invited"),
      ),
    )
    .limit(1);
  return row ? { name: row.name, email: maskEmail(row.email) } : null;
}

export const INVALID_INVITATION_MESSAGE =
  "This invitation link is invalid or has expired. Ask your administrator to send a new invitation.";

/**
 * Public: sets the invitee's password and activates the employee. Consumes
 * the token in the same transaction. Signs nobody in: the employee then
 * signs in normally.
 */
export async function acceptInvitation(
  input: unknown,
  context: AuditContext = {},
): Promise<{ ok: true }> {
  const { token, password } = parseInput(acceptInvitationSchema, input);
  // Hashed before the transaction: scrypt is deliberately slow.
  const passwordHash = await hashPassword(password);
  const tokenHash = hashInvitationToken(token);
  try {
    return await db.transaction(async (tx) => {
      // Single use: a concurrent accept waits on this row and then finds
      // consumed_at set, so it updates nothing.
      const [inv] = await tx
        .update(employeeInvitation)
        .set({ consumedAt: new Date() })
        .where(
          and(
            eq(employeeInvitation.tokenHash, tokenHash),
            isNull(employeeInvitation.consumedAt),
            isNull(employeeInvitation.revokedAt),
            gt(employeeInvitation.expiresAt, new Date()),
          ),
        )
        .returning({
          id: employeeInvitation.id,
          employeeUserId: employeeInvitation.employeeUserId,
        });
      if (!inv) throw conflict(INVALID_INVITATION_MESSAGE);

      const [target] = await tx
        .select({ status: employee.status, version: employee.version })
        .from(employee)
        .where(eq(employee.userId, inv.employeeUserId))
        .for("update");
      if (!target || target.status !== "invited") {
        throw conflict(INVALID_INVITATION_MESSAGE);
      }
      if (await hasCredentialAccount(tx, inv.employeeUserId)) {
        throw conflict(INVALID_INVITATION_MESSAGE);
      }

      const now = new Date();
      await tx.insert(account).values({
        userId: inv.employeeUserId,
        accountId: inv.employeeUserId,
        providerId: "credential",
        password: passwordHash,
      });
      await tx
        .update(user)
        .set({ emailVerified: true, updatedAt: now })
        .where(eq(user.id, inv.employeeUserId));
      await tx
        .update(employee)
        .set({
          status: "active",
          version: target.version + 1,
          updatedBy: inv.employeeUserId,
          updatedAt: now,
        })
        .where(eq(employee.userId, inv.employeeUserId));
      await writeAudit(tx, {
        actorUserId: inv.employeeUserId,
        actorType: "employee",
        action: "employee.invitation_accepted",
        entityType: "employee",
        entityId: inv.employeeUserId,
        before: { status: "invited" },
        after: { status: "active", invitationId: inv.id },
        context: { ...context, via: "invitation" },
      });
      return { ok: true as const };
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    translateDbError(e);
  }
}

/** For the details page: the open invitation's state, without secrets. */
export async function invitationState(employeeUserId: string) {
  const inv = await findOpenInvitation(db, employeeUserId);
  if (!inv) return null;
  return {
    id: inv.id,
    email: inv.email,
    createdAt: inv.createdAt,
    expiresAt: inv.expiresAt,
    expired: inv.expiresAt.getTime() <= Date.now(),
    lastSentAt: inv.lastSentAt,
    lastSendFailed: inv.lastSendFailed,
  };
}
