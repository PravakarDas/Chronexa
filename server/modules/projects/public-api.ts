// Read-only helpers for other modules (Clients now; Tasks, Finance, the
// client portal, REST and MCP later). No authorization here: callers have
// already authorised their own action and record scope. Nothing returned
// here reveals project names, codes or counts.
import "server-only";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { OPEN_CATEGORIES } from "./constants";
import { project } from "./schema";

/**
 * True when the client has an open (open or on_hold category), non-archived
 * project. Used by the client archive action after it has locked the client
 * row FOR UPDATE; project inserts and reopenings lock that row FOR SHARE, so
 * none can slip in between this check and the archive (the database trigger
 * client_project_guard enforces the same rule).
 */
export async function clientHasOpenProjects(
  tx: DbExecutor,
  clientId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ one: sql<number>`1` })
    .from(project)
    .where(
      and(
        eq(project.clientId, clientId),
        inArray(project.statusCategory, [...OPEN_CATEGORIES]),
        isNull(project.archivedAt),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Message of the database guard client_project_guard (migration 0007). */
export const CLIENT_OPEN_PROJECTS_GUARD_MESSAGE =
  "A client with open projects cannot be archived";
