import { db } from "@/db";
import * as schema from "@/db/schema";
import { getSocialProviderConfig } from "@/lib/auth-providers";
import { generateRandomUUID } from "@/lib/generate-random-uuid";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

export const auth = betterAuth({
  baseURL: process.env.BETTER_AUTH_URL!,
  trustedOrigins: [process.env.BETTER_AUTH_URL!],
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
  advanced: {
    database: {
      generateId: generateRandomUUID,
    },
  },
});
