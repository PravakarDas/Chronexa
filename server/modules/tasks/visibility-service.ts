// Client visibility of one task or milestone, and nothing else. Needs
// tasks.manage_visibility or tasks.manage_milestone_visibility inside the
// actor's scope. Unlike every other task change it is also allowed in a
// completed or cancelled project, so finished work can be shown or hidden;
// archived projects and clients stay read-only. The database enforces the
// same exception (chronexa_visibility_only_change). Subtasks are separate
// records: changing a parent changes only the parent.
import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import {
  lockMilestoneForChange,
  lockTaskForChange,
  rethrowTaskError,
} from "./repository";
import { milestone, task } from "./schema";
import {
  setMilestoneVisibilitySchema,
  setTaskVisibilitySchema,
} from "./validation";

const TASK_KEY = "tasks.manage_visibility";
const MILESTONE_KEY = "tasks.manage_milestone_visibility";

export async function setTaskVisibility(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, TASK_KEY, registry);
  const data = parseInput(setTaskVisibilitySchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockTaskForChange(
        tx,
        actor,
        [TASK_KEY],
        data.taskId,
        registry,
        { expectedVersion: data.expectedVersion, allowClosedProject: true },
      );
      if (target.visibility === data.visibility)
        return { changed: false, version: target.version };
      const version = target.version + 1;
      await tx
        .update(task)
        .set({
          visibility: data.visibility,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(task.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.visibility_changed",
        entityType: "task",
        entityId: target.id,
        before: { visibility: target.visibility },
        after: { visibility: data.visibility },
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function setMilestoneVisibility(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, MILESTONE_KEY, registry);
  const data = parseInput(setMilestoneVisibilitySchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockMilestoneForChange(
        tx,
        actor,
        [MILESTONE_KEY],
        data.milestoneId,
        registry,
        { expectedVersion: data.expectedVersion, allowClosedProject: true },
      );
      if (target.visibility === data.visibility)
        return { changed: false, version: target.version };
      const version = target.version + 1;
      await tx
        .update(milestone)
        .set({
          visibility: data.visibility,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(milestone.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "milestone.visibility_changed",
        entityType: "milestone",
        entityId: target.id,
        before: { visibility: target.visibility },
        after: { visibility: data.visibility },
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}
