import "dotenv/config";
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./db/migrations",
  schema: [
    "./db/schema.ts",
    "./server/modules/access/schema.ts",
    "./server/modules/employees/schema.ts",
    "./server/modules/reference-data/schema.ts",
    "./server/modules/clients/schema.ts",
    "./server/modules/projects/schema.ts",
    "./server/modules/tasks/schema.ts",
    "./server/modules/timesheets/schema.ts",
    "./server/modules/finance/schema.ts",
    "./server/modules/tags/schema.ts",
    "./server/modules/portal/schema.ts",
    "./server/core/audit/schema.ts",
  ],
  dialect: "postgresql",
  dbCredentials: {
    // Migrations run as the table owner. In production that is a separate
    // account from the application's runtime role (docs/DATABASE.md); locally
    // one role does both, so DATABASE_URL is used when this is not set.
    url: process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL!,
  },
});
