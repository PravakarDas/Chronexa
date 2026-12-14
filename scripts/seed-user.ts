// Development-only seed: creates one local admin login for the starter.
// --force resets that login's password in place (never deletes the user).
// Credentials come from SEED_ADMIN_* environment variables and are never
// hardcoded or printed. Refuses to run in production or against a
// non-loopback database host.
import "dotenv/config";
import { hashPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../db";
import { account, user } from "../db/schema";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const MIN_PASSWORD_LENGTH = 12;

function fail(message: string): never {
  throw new Error(message);
}

function readConfig() {
  if (process.env.NODE_ENV === "production") {
    fail("Refusing to seed: NODE_ENV is production.");
  }

  const databaseUrl =
    process.env.DATABASE_URL ?? fail("DATABASE_URL is not set.");
  let host: string;
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    fail("DATABASE_URL is not a valid URL.");
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    fail("Refusing to seed: DATABASE_URL does not point to a local database.");
  }

  const name = process.env.SEED_ADMIN_NAME?.trim() || "Local Admin";
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;

  if (!email || !password) {
    fail("Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD in .env to seed.");
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    fail(
      `SEED_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`,
    );
  }

  return { name, email, password };
}

async function seed() {
  const resetPassword = process.argv.includes("--force");
  const { name, email, password } = readConfig();

  const existing = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, email))
    .limit(1);

  if (existing.length > 0 && !resetPassword) {
    console.log(
      "Seed admin already exists; skipping (use --force to reset its password).",
    );
    return;
  }

  const hashedPassword = await hashPassword(password);

  if (existing.length > 0) {
    // Reset the password in place. The user row is never deleted, so its ID,
    // employee record (the protected administrator), sessions and audit
    // references are preserved.
    const userId = existing[0].id;
    await db.transaction(async (tx) => {
      const updated = await tx
        .update(account)
        .set({ password: hashedPassword, updatedAt: new Date() })
        .where(
          and(eq(account.userId, userId), eq(account.providerId, "credential")),
        )
        .returning({ id: account.id });
      if (updated.length === 0) {
        await tx.insert(account).values({
          userId,
          accountId: userId,
          providerId: "credential",
          password: hashedPassword,
        });
      }
    });
    console.log(
      "Seed admin password reset. Sign in with the SEED_ADMIN_* values from .env.",
    );
    return;
  }

  await db.transaction(async (tx) => {
    const [newUser] = await tx
      .insert(user)
      .values({ name, email, emailVerified: true })
      .returning({ id: user.id });

    await tx.insert(account).values({
      userId: newUser.id,
      accountId: newUser.id,
      providerId: "credential",
      password: hashedPassword,
    });
  });

  console.log(
    "Seed admin created. Sign in with the SEED_ADMIN_* values from .env, then run pnpm access:bootstrap.",
  );
}

seed()
  .catch((error: unknown) => {
    console.error(
      "Seed failed:",
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
