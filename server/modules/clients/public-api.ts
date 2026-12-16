// Read-only helpers for other modules (future Projects, Client Portal,
// REST/MCP adapters). They never return internal notes.
import "server-only";
import { type SQL, eq } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import type { Grant } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { client } from "./schema";

/**
 * Client administration and new work for a client (editing it, its
 * contacts and lifecycle; creating or duplicating projects into it) are
 * limited to clients the actor owns, unless clients.view is held at All.
 * Clients reached only through projects (Assigned scope) are read-only and
 * never accept new projects from that access, so a project assignment
 * cannot be turned into lasting client access by creating an owned project.
 * Needs no clients.update: it is a relationship check, not a permission.
 */
export function mayManageClient(
  actor: { userId: string },
  viewGrant: Grant,
  ownerUserId: string | null,
): boolean {
  return viewGrant.scope === "all" || ownerUserId === actor.userId;
}

/** SQL form of mayManageClient (undefined = every client). */
export function manageableClientCondition(
  actor: { userId: string },
  viewGrant: Grant,
): SQL | undefined {
  return viewGrant.scope === "all"
    ? undefined
    : eq(client.ownerUserId, actor.userId);
}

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
