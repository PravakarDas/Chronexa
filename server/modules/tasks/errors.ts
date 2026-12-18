// Translation of the migration 0009 trigger messages and task constraints
// into friendly AppErrors. No module imports besides the task constants, so
// the Projects and Employees services can use it (through public-api.ts)
// without import cycles. A test raises the messages against the database
// and checks that every key below is raised by the migration.
import "server-only";
import { AppError, conflict } from "@/server/core/authz/errors";
import {
  TASK_COMMENT_DB_MESSAGES as CM,
  TASK_DB_MESSAGES as M,
} from "./constants";

/** Database message → message shown to the user. */
export const TASK_GUARD_MESSAGES: Readonly<Record<string, string>> = {
  [M.archivedClient]:
    "This project's client is archived, so its tasks and milestones are read-only. Restore the client first.",
  [M.archivedProject]:
    "This project is archived, so its tasks and milestones are read-only. Restore the project first.",
  [M.closedProject]:
    "This project is completed or cancelled, so its tasks and milestones are read-only. Reopen the project first.",
  [M.newTaskOpen]: "A new task must start in an open or on-hold status.",
  [M.inactiveStatus]: "This status is inactive and cannot be chosen.",
  [M.closedToClosed]:
    "Reopen the task before moving it to another closed status.",
  [M.projectOwnerInactive]: M.projectOwnerInactive,
  [M.ownerNotEligible]:
    "Choose an owner who is an active employee and the project owner or a current team member.",
  [M.parentClosed]:
    "Subtasks cannot be added to, moved under or reopened under a completed or cancelled task.",
  [M.treeCycle]: "A task cannot be moved under itself or one of its subtasks.",
  [M.treeDepth]: "Tasks can be nested at most 10 levels deep.",
  [M.treeDependency]:
    "A task cannot be moved where it would depend on its own ancestor or subtask.",
  [M.openSubtasks]: "A task cannot be completed while it has open subtasks.",
  [M.openPredecessors]:
    "A task cannot be completed while a predecessor is open.",
  [M.milestoneClosed]: "Tasks can only be linked to an open milestone.",
  [M.newMilestoneOpen]: "A new milestone must start open.",
  [M.assigneeNotEligible]:
    "Only active employees who are the project owner or a current team member can be assigned to tasks.",
  [M.dependencyCycle]: "This dependency would create a cycle.",
  [M.dependencyTree]:
    "A task cannot depend on its own ancestor or subtask, or the reverse.",
  [M.dependencyLimit]: "A task can have at most 50 predecessors.",
  [M.projectCompleteOpenTasks]:
    "This project still has open or on-hold tasks. Complete or cancel them first.",
  [M.projectCompleteOpenMilestones]:
    "This project still has open milestones. Complete or cancel them first.",
  [M.projectCancelOpenWork]:
    "This project still has open tasks or milestones. Confirm their cancellation together with the project.",
  [M.projectOwnerActive]: "Choose an active employee as the owner.",
  [M.employeeOwnsProjects]: M.employeeOwnsProjects,
  [M.ownershipOwner]:
    "Every open task needs an owner who is an active project owner or team member. Reload and try again.",
  [M.ownershipAssignee]:
    "Every assignee of an open task must be an active project owner or team member. Reload and try again.",
  [M.statusSetActive]: "Each status category needs at least one active status.",
  [M.statusSetDefault]: "Exactly one default status is required.",
};

/** Migration 0011 (comments) message → message shown to the user. */
export const TASK_COMMENT_GUARD_MESSAGES: Readonly<Record<string, string>> = {
  [CM.commentRemoved]: "This comment was removed and cannot be changed.",
  [CM.commentWindow]:
    "Comments can only be edited within 15 minutes of posting. Add a new comment instead.",
};

type PgErrorFields = { code?: string; constraint?: string; message?: string };

function pgFields(e: unknown): PgErrorFields {
  const c = (e as { cause?: PgErrorFields })?.cause;
  const d = e as PgErrorFields;
  const pg = c?.code ? c : d;
  return { code: pg?.code, constraint: pg?.constraint, message: pg?.message };
}

/**
 * The friendly AppError for a task trigger message or task constraint, or
 * null when the error is something else (the caller translates it).
 */
export function taskGuardError(e: unknown): AppError | null {
  if (e instanceof AppError) return e;
  const { code, constraint, message } = pgFields(e);
  if (message !== undefined && Object.hasOwn(TASK_GUARD_MESSAGES, message)) {
    return conflict(TASK_GUARD_MESSAGES[message]);
  }
  if (
    message !== undefined &&
    Object.hasOwn(TASK_COMMENT_GUARD_MESSAGES, message)
  ) {
    return conflict(TASK_COMMENT_GUARD_MESSAGES[message]);
  }
  if (code === "23505") {
    switch (constraint) {
      case "task_status_label_lower_uq":
        return conflict("A status with this label already exists.", {
          field: "label",
        });
      case "task_assignment_current_uq":
        return conflict("This employee is already assigned to the task.");
      case "task_dependency_pair_uq":
        return conflict("This dependency already exists.");
      case "task_status_default_uq":
        return conflict(
          "Another change happened at the same time. Please try again.",
        );
    }
  }
  return null;
}

/** Throws the friendly error for a task database error; otherwise returns. */
export function throwTaskGuardError(e: unknown): void {
  const err = taskGuardError(e);
  if (err) throw err;
}
