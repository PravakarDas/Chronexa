// Better Auth password-reset callbacks (lib/auth.ts). The reset tokens are
// Better Auth's own: stored hashed in `verification`
// (verification.storeIdentifier), single use, 60 minutes. Chronexa only:
//   1. decides who may receive a reset email (active employees who already
//      have a password; invited, inactive and non-employee users get the
//      same generic response and no token is stored for them);
//   2. builds the link with the token in the URL fragment and sends it;
//   3. audits completed resets.
// lib/auth.ts loads this module lazily, because proxy.ts also imports the
// auth configuration and must not pull in the mail transport.
import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { account } from "@/db/schema";
import { writeAudit } from "@/server/core/audit/write";
import { sendMail } from "@/server/core/mail/send";
import { fragmentLink, passwordResetEmail } from "@/server/core/mail/templates";
import { employee } from "../access/schema";

export const RESET_PASSWORD_PATH = "/reset-password";
export const RESET_TOKEN_TTL_SECONDS = 60 * 60;

/** Only active employees with an existing password may reset it. */
export async function mayResetPassword(userId: string): Promise<boolean> {
  if (typeof userId !== "string" || userId.length === 0) return false;
  const [row] = await db
    .select({ status: employee.status, accountId: account.id })
    .from(employee)
    .innerJoin(
      account,
      and(
        eq(account.userId, employee.userId),
        eq(account.providerId, "credential"),
      ),
    )
    .where(eq(employee.userId, userId))
    .limit(1);
  return row?.status === "active";
}

/**
 * Sends the reset email. Not awaited by the caller, so the response time of
 * POST /request-password-reset does not reveal whether an email was sent.
 */
export async function sendPasswordResetEmail(input: {
  user: { id: string; name: string; email: string };
  token: string;
}): Promise<void> {
  await sendMail(
    passwordResetEmail({
      to: input.user.email,
      name: input.user.name,
      link: fragmentLink(RESET_PASSWORD_PATH, input.token),
      expiresInMinutes: RESET_TOKEN_TTL_SECONDS / 60,
    }),
  );
}

export async function recordPasswordReset(userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await writeAudit(tx, {
      actorUserId: userId,
      actorType: "employee",
      action: "employee.password_reset",
      entityType: "employee",
      entityId: userId,
      after: { sessionsRevoked: true },
      context: { via: "password_reset" },
    });
  });
}
