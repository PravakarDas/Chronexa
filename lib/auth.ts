import { db } from "@/db";
import * as schema from "@/db/schema";
import { authRateLimitOptions } from "@/lib/auth-rate-limit";
import { getSocialProviderConfig } from "@/lib/auth-providers";
import { generateRandomUUID } from "@/lib/generate-random-uuid";
import { CLIENT_IP_HEADER } from "@/server/core/trusted-proxy";
import { isAcceptableNewPassword } from "@/lib/password-policy";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";

// Loaded lazily: proxy.ts imports this file, and the reset callbacks (mail
// transport, audit) only ever run inside the /api/auth route handler.
const passwordReset = () => import("@/server/modules/employees/password-reset");

// Endpoints that set a new password. Better Auth checks only the length; the
// full policy (lib/password-policy.ts) is enforced here as well as in forms.
const NEW_PASSWORD_PATHS = new Set(["/reset-password", "/change-password"]);

/**
 * Better Auth options. A function of the environment so tests can check the
 * production settings (Secure cookies) without changing the running config.
 * Deployment rules (https, trusted proxy) are enforced at server start by
 * instrumentation.ts; see docs/SECURITY.md.
 */
export function authOptions(
  env: Record<string, string | undefined> = process.env,
) {
  const baseURL = env.BETTER_AUTH_URL;
  return {
    baseURL,
    trustedOrigins: baseURL ? [baseURL] : [],
    database: drizzleAdapter(db, {
      provider: "pg",
      schema,
    }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      // Chronexa has no public registration. Staff accounts are created by
      // authorised administrators; clients use magic links. With this set,
      // POST /api/auth/sign-up/email is rejected server-side. Email/password
      // sign-in for existing accounts is unaffected.
      disableSignUp: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      // Standard Better Auth password reset (docs/SECURITY.md). Tokens are
      // single use, 60 minutes, stored hashed (verification.storeIdentifier)
      // and sent only to active employees who have a password (see the
      // verification hook below). The emailed link carries the token in the
      // URL fragment, and the reset page posts it to /api/auth/reset-password.
      resetPasswordTokenExpiresIn: 60 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({
        user,
        token,
      }: {
        user: { id: string; name: string; email: string };
        token: string;
      }) => {
        // Not awaited: the response time must not reveal whether an email
        // was sent. Failures are logged without content.
        void passwordReset()
          .then((m) => m.sendPasswordResetEmail({ user, token }))
          .catch(() => console.error("[auth] Password reset email failed."));
      },
      onPasswordReset: async ({ user }: { user: { id: string } }) => {
        await (await passwordReset()).recordPasswordReset(user.id);
      },
    },
    verification: {
      // Reset tokens are looked up by hash; the database never holds them.
      storeIdentifier: "hashed" as const,
    },
    databaseHooks: {
      verification: {
        create: {
          // A reset token is stored (and the email sent) only for active
          // employees with a password. Everyone else gets Better Auth's
          // generic "check your email" response and nothing is sent.
          before: async (
            data: { value?: unknown },
            ctx: { path?: string } | null | undefined,
          ) => {
            if (ctx?.path !== "/request-password-reset") return;
            const allowed = await (
              await passwordReset()
            ).mayResetPassword(String(data.value ?? ""));
            if (!allowed) return false;
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (!NEW_PASSWORD_PATHS.has(ctx.path)) return;
        const pw = (ctx.body as { newPassword?: unknown } | undefined)
          ?.newPassword;
        if (typeof pw !== "string" || !isAcceptableNewPassword(pw)) {
          throw new APIError("BAD_REQUEST", {
            code: "PASSWORD_POLICY",
            message:
              "Password must be 12-128 characters with uppercase, lowercase, number and special character (!@#$%^&*).",
          });
        }
      }),
    },
    // OAuth providers are optional and only enabled when fully configured.
    socialProviders: getSocialProviderConfig(),
    account: {
      // Accounts are created by administrators only. An OAuth sign-in must
      // never attach itself to an existing user by matching email
      // (GHSA-g38m-r43w-p2q7 class of takeover).
      accountLinking: { enabled: false },
    },
    // PostgreSQL-backed, enabled in every environment (lib/auth-rate-limit.ts).
    rateLimit: authRateLimitOptions(env),
    advanced: {
      ipAddress: {
        // Only the header the auth route handler sets from the trusted-proxy
        // rules. Client-supplied forwarding headers are never read here.
        ipAddressHeaders: [CLIENT_IP_HEADER],
      },
      // Secure cookies whenever the public URL is https (every real
      // deployment; instrumentation.ts refuses plain http outside loopback).
      useSecureCookies: !!baseURL?.startsWith("https://"),
      // Never infer the origin from X-Forwarded-Host/Proto: baseURL is fixed.
      trustedProxyHeaders: false,
      database: {
        generateId: generateRandomUUID,
      },
    },
  };
}

export const auth = betterAuth(authOptions());
