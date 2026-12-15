import { db } from "@/db";
import * as schema from "@/db/schema";
import { authRateLimitOptions } from "@/lib/auth-rate-limit";
import { getSocialProviderConfig } from "@/lib/auth-providers";
import { generateRandomUUID } from "@/lib/generate-random-uuid";
import { CLIENT_IP_HEADER } from "@/server/core/trusted-proxy";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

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
