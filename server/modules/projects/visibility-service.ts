// Showing a project in the client portal or hiding it, and nothing else.
// Needs projects.manage_visibility (not projects.update) inside the actor's
// projects.view scope. Completed and cancelled projects can change both ways;
// an archived project can only be hidden (the database enforces both rules
// again, and that nothing else changes with it). An archived client's
// projects stay read-only.
import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { lockProjectForChange, rethrowProjectError } from "./repository";
import { project } from "./schema";
import { setProjectVisibilitySchema } from "./validation";

const KEY = "projects.manage_visibility";

export const ARCHIVED_PUBLISH_MESSAGE =
  "An archived project cannot be shown to the client. Restore it first.";

export async function setProjectVisibility(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(setProjectVisibilitySchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockProjectForChange(
        tx,
        actor,
        [KEY],
        data.projectId,
        registry,
        { expectedVersion: data.expectedVersion, allowArchived: true },
      );
      if (target.archivedAt && data.visibility !== "internal")
        throw conflict(ARCHIVED_PUBLISH_MESSAGE);
      if (target.visibility === data.visibility)
        return { changed: false, version: target.version };
      const version = target.version + 1;
      await tx
        .update(project)
        .set({
          visibility: data.visibility,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(project.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.visibility_changed",
        entityType: "project",
        entityId: target.id,
        before: { visibility: target.visibility },
        after: { visibility: data.visibility },
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}
