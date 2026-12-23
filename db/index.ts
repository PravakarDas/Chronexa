import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as auditSchema from "../server/core/audit/schema";
import * as accessSchema from "../server/modules/access/schema";
import * as clientsSchema from "../server/modules/clients/schema";
import * as employeesSchema from "../server/modules/employees/schema";
import * as financeSchema from "../server/modules/finance/schema";
import * as portalSchema from "../server/modules/portal/schema";
import * as projectsSchema from "../server/modules/projects/schema";
import * as referenceDataSchema from "../server/modules/reference-data/schema";
import * as tagsSchema from "../server/modules/tags/schema";
import * as tasksSchema from "../server/modules/tasks/schema";
import * as timesheetsSchema from "../server/modules/timesheets/schema";
import * as authSchema from "./schema";

const schema = {
  ...authSchema,
  ...accessSchema,
  ...employeesSchema,
  ...referenceDataSchema,
  ...clientsSchema,
  ...projectsSchema,
  ...tasksSchema,
  ...timesheetsSchema,
  ...financeSchema,
  ...tagsSchema,
  ...portalSchema,
  ...auditSchema,
};

function createPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    // `next build` imports route modules to collect page data but never
    // queries the database, and images are built without secrets
    // (docs/SECURITY.md). pg connects lazily, so an unconfigured pool is
    // harmless there; any query would still fail loudly. At runtime a missing
    // DATABASE_URL is always an error.
    if (process.env.NEXT_PHASE === "phase-production-build") {
      return new Pool({ max: 1 });
    }
    throw new Error("DATABASE_URL is not set.");
  }
  return new Pool({ connectionString, max: 10 });
}

// Reuse one pool per process. In development, Next.js hot reload re-evaluates
// modules, so the pool is cached on globalThis to avoid leaking connections.
const globalForDb = globalThis as unknown as { chronexaPool?: Pool };

export const pool: Pool = globalForDb.chronexaPool ?? createPool();

if (process.env.NODE_ENV !== "production") {
  globalForDb.chronexaPool = pool;
}

export const db = drizzle({ client: pool, schema });

export type Database = typeof db;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/** A database handle or an open transaction. */
export type DbExecutor = Database | Transaction;
