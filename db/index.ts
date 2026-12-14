import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

function createPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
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
