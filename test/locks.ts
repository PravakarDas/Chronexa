// Helpers for tests that prove one database connection waits for another.
import { pool } from "@/db";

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
