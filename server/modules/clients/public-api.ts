// Read-only helpers for other modules (future Projects, Client Portal,
// REST/MCP adapters). They never return internal notes.
import "server-only";
import { eq } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { conflict, notFound } from "@/server/core/authz/errors";
import { client } from "./schema";

/**
 * New projects may only be created for active, non-archived clients. Locks
 * the client row (FOR SHARE) so a concurrent deactivation or archive waits
 * for the caller's transaction. Callers authorise their own action and the
 * client's scope first.
 */
export async function assertClientOpenForNewWork(
  tx: DbExecutor,
  clientId: string,
): Promise<void> {
  const [row] = await tx
    .select({ status: client.status, archivedAt: client.archivedAt })
    .from(client)
    .where(eq(client.id, clientId))
    .for("share");
  if (!row) throw notFound("Client not found.");
  if (row.archivedAt) throw conflict("This client is archived.");
  if (row.status !== "active") throw conflict("This client is inactive.");
}
