// Project status and archive lifecycle. One service for every status
// change: the detail page, the Kanban board (drag and drop and "Move to"),
// and future REST/MCP adapters all call changeProjectStatus.
//
// Transitions (by status category; labels never decide anything):
//   open/on_hold → open/on_hold          projects.change_status
//   open/on_hold → completed             projects.change_status
//   open/on_hold → cancelled             projects.cancel
//   completed/cancelled → open/on_hold   projects.reopen; client active
//   completed/cancelled → any closed     refused (reopen first)
// A newly chosen status must be active (locked FOR SHARE; the database
// checks it too). Completing sets the completion date (default: today in the
// company timezone; never in the future) and completed_at/by; cancelling
// sets cancelled_at/by and an optional reason (internal notes field group);
// reopening clears them. The database keeps the values in
// project_status_change.
//
// Archiving needs a completed or cancelled project; archived projects (and
// projects of archived clients) are read-only until restored.
//
// Tasks and milestones (Tasks module, D8 and C5): completing is refused while
// the project has open or on-hold tasks or open milestones, whatever the
// actor's task permissions or the Tasks module state. Cancelling while they
// remain needs a confirmation of the current state: the opaque
// cancellationConfirmation token returned by the previous refusal, or (for
// actors who can see every one of those records) the confirmed counts. The
// open records are then cancelled in the same transaction (projects.cancel
// only), otherwise nothing changes and a fresh confirmation is returned.
// Exact counts are disclosed only to actors who can see all that work; the
// others get generic messages (approved 2026-12-18). Reopening the project
// does not reopen them. The database refuses both transitions while open
// records remain.
import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { companyToday } from "@/lib/company-time";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, validation } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import {
  assertProjectCompletable,
  cancelProjectOpenWork,
  throwTaskGuardError,
} from "../tasks/public-api";
import { isClosedCategory, isOpenCategory } from "./constants";
import { assertWritable } from "./project-service";
import {
  findStatus,
  lockProjectForChange,
  rethrowProjectError,
} from "./repository";
import { project } from "./schema";
import {
  changeStatusSchema,
  completionDateSchema,
  projectRefSchema,
} from "./validation";

function assertCompletionDate(date: string, today: string) {
  if (date > today) {
    throw validation("The completion date cannot be in the future.", {
      issues: [
        {
          path: "completionDate",
          message: "The completion date cannot be in the future.",
        },
      ],
    });
  }
}

export async function changeProjectStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "projects.change_status", registry);
  const data = parseInput(changeStatusSchema, input);
  if (data.cancellationReason !== null) {
    assertWritable(actor, ["cancellationReason"], registry);
  }
  try {
    return await db.transaction(async (tx) => {
      const { me, target, clientState } = await lockProjectForChange(
        tx,
        actor,
        ["projects.change_status"],
        data.projectId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      const fromStatus = await findStatus(tx, target.statusId);
      const status = await findStatus(tx, data.statusId, true);
      if (!status) {
        throw conflict("Choose a status from the list.", { field: "statusId" });
      }
      if (status.id === target.statusId) {
        throw conflict("The project already has this status.");
      }
      if (!status.isActive) {
        throw conflict("This status is inactive and cannot be chosen.", {
          field: "statusId",
        });
      }
      const from = target.statusCategory;
      const to = status.category;
      if (isClosedCategory(from) && isClosedCategory(to)) {
        throw conflict(
          "Reopen the project before moving it to another closed status.",
        );
      }
      const reopening = isClosedCategory(from) && isOpenCategory(to);
      if (reopening) {
        authorize(me, "projects.reopen", registry);
        if (clientState.status !== "active") {
          throw conflict("Activate the client before reopening this project.");
        }
      }
      if (to === "cancelled") authorize(me, "projects.cancel", registry);
      if (data.completionDate !== null && to !== "completed") {
        throw validation("A completion date is only used when completing.", {
          issues: [
            {
              path: "completionDate",
              message: "A completion date is only used when completing.",
            },
          ],
        });
      }
      if (data.cancellationReason !== null) {
        if (to !== "cancelled") {
          throw validation("A reason is only used when cancelling.", {
            issues: [
              {
                path: "cancellationReason",
                message: "A reason is only used when cancelling.",
              },
            ],
          });
        }
        assertWritable(me, ["cancellationReason"], registry);
      }

      const now = new Date();
      const set: Partial<typeof project.$inferInsert> = {
        statusId: status.id,
        statusCategory: to,
      };
      const before: Record<string, unknown> = {
        statusId: target.statusId,
        statusLabel: fromStatus?.label ?? null,
        statusCategory: from,
      };
      const after: Record<string, unknown> = {
        statusId: status.id,
        statusLabel: status.label,
        statusCategory: to,
      };
      let action = "project.status_changed";
      let cascade: {
        cancelledTasks: number;
        cancelledMilestones: number;
      } | null = null;
      if (to === "completed" && !isClosedCategory(from)) {
        await assertProjectCompletable(tx, target.id, { actor: me, registry });
      }
      if (to === "cancelled" && !isClosedCategory(from)) {
        // Tasks and milestones first (the database refuses the project
        // change while they are open), all in this transaction.
        cascade = await cancelProjectOpenWork(
          tx,
          { userId: me.userId, context: auditContext(me) },
          { id: target.id, version: target.version, targetStatusId: status.id },
          { actor: me, registry },
          {
            openTasks: data.confirmedOpenTasks,
            openMilestones: data.confirmedOpenMilestones,
            token: data.cancellationConfirmation,
          },
        );
      }
      if (to === "completed") {
        const today = companyToday();
        const date = data.completionDate ?? today;
        assertCompletionDate(date, today);
        set.actualCompletionDate = date;
        set.completedAt = now;
        set.completedBy = me.userId;
        after.actualCompletionDate = date;
        action = "project.completed";
      } else if (to === "cancelled") {
        set.cancelledAt = now;
        set.cancelledBy = me.userId;
        set.cancellationReason = data.cancellationReason;
        if (data.cancellationReason !== null) {
          // The reason is internal; its text is never audited.
          after.cancellationReasonChanged = true;
        }
        if (
          cascade &&
          (cascade.cancelledTasks || cascade.cancelledMilestones)
        ) {
          // A marker only: the project's activity is read by people who may
          // not see its tasks. Each cancelled task and milestone has its
          // own entry (cause project_cancelled), shown by record scope.
          after.cancelledOpenWork = true;
        }
        action = "project.cancelled";
      } else if (reopening) {
        set.actualCompletionDate = null;
        set.completedAt = null;
        set.completedBy = null;
        set.cancelledAt = null;
        set.cancelledBy = null;
        set.cancellationReason = null;
        if (target.actualCompletionDate) {
          before.actualCompletionDate = target.actualCompletionDate;
        }
        action = "project.reopened";
      }
      const version = target.version + 1;
      await tx
        .update(project)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: now })
        .where(eq(project.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action,
        entityType: "project",
        entityId: target.id,
        before,
        after,
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    throwTaskGuardError(e);
    rethrowProjectError(e);
  }
}

/** Corrects the completion date of a completed project. */
export async function setCompletionDate(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "projects.change_status", registry);
  const data = parseInput(completionDateSchema, input);
  const date = data.completionDate;
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockProjectForChange(
        tx,
        actor,
        ["projects.change_status"],
        data.projectId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      if (target.statusCategory !== "completed") {
        throw conflict("Only a completed project has a completion date.");
      }
      assertCompletionDate(date, companyToday());
      if (date === target.actualCompletionDate) {
        return { version: target.version };
      }
      const version = target.version + 1;
      await tx
        .update(project)
        .set({
          actualCompletionDate: date,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(project.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.completion_date_changed",
        entityType: "project",
        entityId: target.id,
        before: { actualCompletionDate: target.actualCompletionDate },
        after: { actualCompletionDate: date },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}

export async function archiveProject(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "projects.archive", registry);
  const data = parseInput(projectRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockProjectForChange(
        tx,
        actor,
        ["projects.archive"],
        data.projectId,
        registry,
        { expectedVersion: data.expectedVersion, allowArchived: true },
      );
      if (target.archivedAt)
        throw conflict("This project is already archived.");
      if (!isClosedCategory(target.statusCategory)) {
        throw conflict("Only completed or cancelled projects can be archived.");
      }
      const now = new Date();
      const version = target.version + 1;
      await tx
        .update(project)
        .set({
          archivedAt: now,
          archivedBy: me.userId,
          version,
          updatedBy: me.userId,
          updatedAt: now,
        })
        .where(eq(project.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.archived",
        entityType: "project",
        entityId: target.id,
        before: { archived: false },
        after: { archived: true },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}

export async function restoreProject(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "projects.restore", registry);
  const data = parseInput(projectRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockProjectForChange(
        tx,
        actor,
        ["projects.restore"],
        data.projectId,
        registry,
        { expectedVersion: data.expectedVersion, allowArchived: true },
      );
      if (!target.archivedAt) throw conflict("This project is not archived.");
      const version = target.version + 1;
      await tx
        .update(project)
        .set({
          archivedAt: null,
          archivedBy: null,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(project.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.restored",
        entityType: "project",
        entityId: target.id,
        before: { archived: true },
        after: { archived: false },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}
