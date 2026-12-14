// Development-only seed: creates one local admin login for the starter.
// Credentials come from SEED_ADMIN_* environment variables and are never
// hardcoded or printed. Refuses to run in production or against a
// non-loopback database host.
import "dotenv/config";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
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
  const forceRecreate = process.argv.includes("--force");
  const { name, email, password } = readConfig();

  const existing = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, email))
    .limit(1);

  if (existing.length > 0 && !forceRecreate) {
    console.log(
      "Seed admin already exists; skipping (use --force to recreate).",
    );
    return;
  }

  const hashedPassword = await hashPassword(password);

  await db.transaction(async (tx) => {
    if (existing.length > 0) {
      // Sessions and accounts cascade on user delete.
      await tx.delete(user).where(eq(user.email, email));
    }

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
    existing.length > 0
      ? "Seed admin recreated. Sign in with the SEED_ADMIN_* values from .env."
      : "Seed admin created. Sign in with the SEED_ADMIN_* values from .env.",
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
