// Task and milestone constants. Pure data: safe to import from client
// components.
import type { MilestoneStatus, TaskStatusCategory } from "./schema";

/** Maximum nesting: a top-level task is level 1 (C1). */
export const MAX_TASK_DEPTH = 10;

/** Maximum predecessors per task (D7). */
export const MAX_TASK_DEPENDENCIES = 50;

/** Task categories that count as open (overdue, blocking, eligibility). */
export const OPEN_TASK_CATEGORIES: readonly TaskStatusCategory[] = [
  "open",
  "on_hold",
];

export const MILESTONE_STATUSES = [
  "open",
  "completed",
  "cancelled",
] as const satisfies readonly MilestoneStatus[];

/**
 * Default task statuses, seeded by migration 0009 (and by the test reset from
 * this list). A test checks that the migration and this list agree.
 */
export const DEFAULT_TASK_STATUSES: readonly {
  label: string;
  category: TaskStatusCategory;
  color: string;
  sortOrder: number;
  isDefault: boolean;
}[] = [
  {
    label: "To Do",
    category: "open",
    color: "gray",
    sortOrder: 10,
    isDefault: true,
  },
  {
    label: "In Progress",
    category: "open",
    color: "blue",
    sortOrder: 20,
    isDefault: false,
  },
  {
    label: "In Review",
    category: "open",
    color: "purple",
    sortOrder: 30,
    isDefault: false,
  },
  {
    label: "Blocked",
    category: "on_hold",
    color: "amber",
    sortOrder: 40,
    isDefault: false,
  },
  {
    label: "Done",
    category: "completed",
    color: "green",
    sortOrder: 50,
    isDefault: false,
  },
  {
    label: "Cancelled",
    category: "cancelled",
    color: "red",
    sortOrder: 60,
    isDefault: false,
  },
];

/**
 * Messages raised by the migration 0009 triggers. Services translate them
 * (later tasks); tests compare against them so a wording change is caught.
 */
export const TASK_DB_MESSAGES = {
  taskDelete: "Tasks cannot be deleted",
  taskIdentity: "Task codes, projects and identities cannot be changed",
  archivedClient:
    "Tasks and milestones of an archived client are read-only; restore the client first",
  archivedProject:
    "Tasks and milestones of an archived project are read-only; restore the project first",
  closedProject:
    "Tasks and milestones of a completed or cancelled project are read-only; reopen the project first",
  newTaskOpen: "A new task must start in an open or on-hold status",
  inactiveStatus: "An inactive task status cannot be chosen",
  closedToClosed:
    "A closed task must be reopened before it can be closed differently",
  projectOwnerInactive:
    "This project's owner is inactive. Choose an active owner.",
  ownerNotEligible:
    "The task owner must be an active employee who is the project owner or a current team member",
  parentClosed:
    "Subtasks cannot be added to, moved under or reopened under a completed or cancelled task",
  treeCycle: "A task cannot be moved under itself or one of its subtasks",
  treeDepth: "Tasks can be nested at most 10 levels deep",
  treeDependency:
    "A task cannot be moved where it would depend on its own ancestor or subtask",
  openSubtasks: "A task cannot be completed while it has open subtasks",
  openPredecessors: "A task cannot be completed while a predecessor is open",
  milestoneClosed: "Tasks can only be linked to an open milestone",
  milestoneDelete: "Milestones cannot be deleted",
  milestoneIdentity: "Milestone projects and identities cannot be changed",
  newMilestoneOpen: "A new milestone must start open",
  childDelete: "Task assignments cannot be deleted",
  childMove: "Task records cannot move to another task or project",
  assigneeNotEligible:
    "Only active employees who are the project owner or a current team member can be assigned to tasks",
  assignmentStartsRemoved: "A new task assignment cannot start removed",
  assignmentRemoved: "A removed task assignment cannot be changed",
  assignmentOnlyRemoval:
    "Only the removal of a task assignment can be recorded",
  dependencyUpdate: "Task dependencies cannot be changed; remove and add them",
  dependencyCycle: "This dependency would create a cycle",
  dependencyTree:
    "A task cannot depend on its own ancestor or subtask, or the reverse",
  dependencyLimit: "A task can have at most 50 predecessors",
  projectCompleteOpenTasks:
    "A project cannot be completed while it has open tasks",
  projectCompleteOpenMilestones:
    "A project cannot be completed while it has open milestones",
  projectCancelOpenWork:
    "Cancel the open tasks and milestones of a project before cancelling it",
  projectOwnerActive: "The project owner must be an active employee",
  employeeOwnsProjects:
    "Transfer this employee's projects to an active owner first",
  ownershipOwner:
    "Every open task needs an owner who is an active project owner or team member",
  ownershipAssignee:
    "Every assignee of an open task must be an active project owner or team member",
  historyAppendOnly: "Task status history cannot be changed or deleted",
  statusDelete: "Task statuses cannot be deleted",
  statusCategory: "A task status category cannot be changed",
  statusSetActive:
    "Every task status category needs at least one active status",
  statusSetDefault: "Exactly one default task status is required",
} as const;

/** Markdown description limits (database checks agree). */
export const TASK_DESCRIPTION_MAX = 20_000;
export const MILESTONE_DESCRIPTION_MAX = 10_000;

/** Rows per page of the task list. */
export const TASK_PAGE_SIZE = 25;

export const MILESTONE_STATUS_LABELS: Record<MilestoneStatus, string> = {
  open: "Open",
  completed: "Completed",
  cancelled: "Cancelled",
};

/**
 * Reasons recorded with ownership transfers and ended assignments (C3).
 * `task_reopened` is used by the task lifecycle (T8).
 */
export const OWNERSHIP_REASONS = [
  "team_removal",
  "employee_deactivated",
  "project_owner_changed",
  "task_reopened",
] as const;
export type OwnershipReason = (typeof OWNERSHIP_REASONS)[number];

/** Comments (T13): Markdown text limit (database check agrees). */
export const COMMENT_BODY_MAX = 5_000;
/** The author may edit a comment this long after posting (database agrees). */
export const COMMENT_EDIT_WINDOW_MINUTES = 15;

/** Bulk operations (T14): tasks per action, all-or-nothing. */
export const BULK_TASK_LIMIT = 100;

/** Kanban board (T11): cards per open column; closed columns show the latest. */
export const TASK_BOARD_OPEN_LIMIT = 100;
export const TASK_BOARD_CLOSED_LIMIT = 30;

/** Task activity (T10). */
export const TASK_ACTIVITY_PAGE_SIZE = 25;

/** Reports (T12): due soon = today … today + 7 days (C6). */
export const DUE_SOON_DAYS = 7;

/**
 * Messages raised by the migration 0011 comment guard (T13). Kept apart from
 * TASK_DB_MESSAGES, whose tests compare it with migration 0009; a test
 * compares these with migration 0011. The read-only project and client
 * messages are shared with migration 0009.
 */
/**
 * Messages of the migration 0012 completion guard. The open-subtask message
 * is the one 0009 uses, so the application maps both triggers the same way.
 */
export const TASK_COMPLETION_DB_MESSAGES = {
  openSubtasks: "A task cannot be completed while it has open subtasks",
  isolation: "Tasks can only be completed in a READ COMMITTED transaction",
} as const;

export const TASK_COMMENT_DB_MESSAGES = {
  commentDelete: "Task comments cannot be deleted",
  commentStart: "A new task comment must start unedited and not removed",
  commentFuture: "A task comment cannot be dated in the future",
  commentIdentity:
    "Task comment authors, tasks and identities cannot be changed",
  commentRemoved: "A removed task comment cannot be changed",
  commentEditRemove: "A task comment cannot be edited and removed at once",
  commentWindow:
    "A task comment can only be edited within 15 minutes of posting",
  commentEditedAt: "An edited task comment must record when it was edited",
} as const;
