// Development-only: makes the SEED_ADMIN_EMAIL account the protected Super
// Admin. Safe to run repeatedly. Never resets or deletes data; never prints
// the email address or any secret.
import "dotenv/config";
import { db, pool } from "../db";
import {
  BootstrapError,
  bootstrapProtectedAdmin,
} from "../server/modules/access/bootstrap";
import { assertLocalDevelopmentDatabase } from "./lib/local-db-guard";

async function main() {
  assertLocalDevelopmentDatabase(process.env.DATABASE_URL);
  const email = process.env.SEED_ADMIN_EMAIL?.trim();
  if (!email) throw new Error("Set SEED_ADMIN_EMAIL in .env.");

  const result = await bootstrapProtectedAdmin(db, email);
  console.log(
    result.status === "created"
      ? "Protected administrator configured: the seeded account now holds the protected Super Admin role."
      : "Already bootstrapped: the seeded account is the protected administrator. Nothing changed.",
  );
}

main()
  .catch((error: unknown) => {
    console.error(
      "Bootstrap failed:",
      error instanceof BootstrapError || error instanceof Error
        ? error.message
        : error,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
