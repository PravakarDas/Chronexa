// Client notes of one task, and nothing else: the only text of a task that
// clients read. Needs tasks.manage_client_notes, not tasks.update. The notes
// do not publish the task; its visibility is a separate decision
// (visibility-service.ts). Closed and archived projects stay read-only, also
// in the database. createTask and updateTask accept the notes with the same
// permission and write the same audit entry.
import "server-only";
import { eq } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { lockTaskForChange, rethrowTaskError } from "./repository";
import { task } from "./schema";
import { setTaskClientNotesSchema } from "./validation";

export const CLIENT_NOTES_KEY = "tasks.manage_client_notes";

/** Records that the notes were written, changed or cleared, never the text. */
export async function auditClientNotes(
  tx: DbExecutor,
  me: Actor,
  t: { id: string; projectId: string },
  before: string | null,
  after: string | null,
): Promise<void> {
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: "task.client_notes_changed",
    entityType: "task",
    entityId: t.id,
    before: { hasClientNotes: before !== null },
    after: {
      projectId: t.projectId,
      hasClientNotes: after !== null,
      clientNotesChanged: true,
    },
    context: auditContext(me),
  });
}

export async function setTaskClientNotes(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, CLIENT_NOTES_KEY, registry);
  const data = parseInput(setTaskClientNotesSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockTaskForChange(
        tx,
        actor,
        [CLIENT_NOTES_KEY],
        data.taskId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      if (target.clientNotes === data.clientNotes)
        return { changed: false, version: target.version };
      const version = target.version + 1;
      await tx
        .update(task)
        .set({
          clientNotes: data.clientNotes,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(task.id, target.id));
      await auditClientNotes(
        tx,
        me,
        target,
        target.clientNotes,
        data.clientNotes,
      );
      return { changed: true, version };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}
