// Helpers for tests that prove one database connection waits for another.
// Deterministic: a test proceeds only once Postgres reports that a backend
// is waiting on a lock, never after a sleep.
import type { PoolClient } from "pg";
import { pool } from "@/db";
import { assertConnectedToTestDatabase } from "./test-database";

/** Resolves once the backend is waiting on a lock; fails after ~5 seconds. */
export async function waitUntilBlocked(pid: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await pool.query<{ w: string | null }>(
      "select wait_event_type as w from pg_stat_activity where pid = $1",
      [pid],
    );
    if (rows[0]?.w === "Lock") return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Backend ${pid} never waited on a lock`);
}

/** The backend that `holderPid` blocks (for services on pooled connections). */
export async function backendBlockedBy(holderPid: number): Promise<number> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await pool.query<{ pid: number }>(
      "select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
      [holderPid],
    );
    if (rows[0]) return rows[0].pid;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`No backend became blocked by ${holderPid}`);
}

const opened: PoolClient[] = [];

/** A dedicated test-database connection with its backend pid. */
export async function openConnection(): Promise<{
  client: PoolClient;
  pid: number;
}> {
  const client = await pool.connect();
  opened.push(client);
  await assertConnectedToTestDatabase((q) => client.query(q));
  const { rows } = await client.query<{ pid: number }>(
    "select pg_backend_pid() as pid",
  );
  return { client, pid: rows[0].pid };
}

/** Rolls back and releases every connection from openConnection(). */
export async function releaseConnections(): Promise<void> {
  for (const c of opened.splice(0)) {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}

/** The database error of a query, or null when it succeeded. */
export async function pgErrorOf(
  p: Promise<unknown>,
): Promise<{ code?: string; message: string } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e as { code?: string; message: string };
  }
}
