"use server";

// Server Actions for tasks, milestones and task statuses. Thin adapters:
// every rule lives in the services, which authorise the actor and the
// record scope themselves. Direct calls with forged ids or fields get the
// same checks.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import { parseInput } from "@/server/core/service-utils";
import { listMilestoneActivity, listTaskActivity } from "./activity-service";
import {
  assignTask,
  taskAssigneeOptions,
  unassignTask,
} from "./assignment-service";
import {
  bulkAssign,
  bulkChangeMilestone,
  bulkChangePriority,
  bulkChangeStatus,
} from "./bulk-service";
import { setTaskClientNotes } from "./client-notes-service";
import {
  addComment,
  editComment,
  listTaskComments,
  removeComment,
} from "./comment-service";
import {
  addDependency,
  dependencyOptions,
  removeDependency,
  taskDependencies,
} from "./dependency-service";
import { changeTaskStatus, taskStatusHistory } from "./lifecycle-service";
import { taskFormOptions } from "./options-service";
import {
  changeMilestoneStatus,
  createMilestone,
  reorderMilestones,
  updateMilestone,
} from "./milestone-service";
import {
  activateTaskStatus,
  createTaskStatus,
  deactivateTaskStatus,
  reorderTaskStatuses,
  setDefaultTaskStatus,
  updateTaskStatus,
} from "./status-service";
import {
  createTask,
  getTask,
  getTaskBoard,
  listTasks,
  updateTask,
} from "./task-service";
import { taskIdSchema } from "./validation";
import {
  setMilestoneVisibility,
  setTaskVisibility,
} from "./visibility-service";

function refresh() {
  revalidatePath("/projects", "layout");
  revalidatePath("/tasks", "layout");
  revalidatePath("/admin/task-statuses");
}

async function run<T>(
  fn: Parameters<typeof runAction<T>>[0],
): Promise<ActionResult<T>> {
  return runAction(async (actor) => {
    const r = await fn(actor);
    refresh();
    return r;
  });
}

// ---------------------------------------------------------------- statuses

export async function createTaskStatusAction(input: unknown) {
  return run((a) => createTaskStatus(a, input));
}
export async function updateTaskStatusAction(input: unknown) {
  return run((a) => updateTaskStatus(a, input));
}
export async function activateTaskStatusAction(input: unknown) {
  return run((a) => activateTaskStatus(a, input));
}
export async function deactivateTaskStatusAction(input: unknown) {
  return run((a) => deactivateTaskStatus(a, input));
}
export async function setDefaultTaskStatusAction(input: unknown) {
  return run((a) => setDefaultTaskStatus(a, input));
}
export async function reorderTaskStatusesAction(input: unknown) {
  return run((a) => reorderTaskStatuses(a, input));
}

// ---------------------------------------------------------------- milestones

export async function createMilestoneAction(input: unknown) {
  return run((a) => createMilestone(a, input));
}
export async function updateMilestoneAction(input: unknown) {
  return run((a) => updateMilestone(a, input));
}
export async function setMilestoneVisibilityAction(input: unknown) {
  return run((a) => setMilestoneVisibility(a, input));
}
export async function changeMilestoneStatusAction(input: unknown) {
  return run((a) => changeMilestoneStatus(a, input));
}
export async function reorderMilestonesAction(input: unknown) {
  return run((a) => reorderMilestones(a, input));
}

// ---------------------------------------------------------------- tasks

export async function createTaskAction(input: unknown) {
  return run((a) => createTask(a, input));
}
export async function updateTaskAction(input: unknown) {
  return run((a) => updateTask(a, input));
}
export async function setTaskVisibilityAction(input: unknown) {
  return run((a) => setTaskVisibility(a, input));
}
export async function setTaskClientNotesAction(input: unknown) {
  return run((a) => setTaskClientNotes(a, input));
}
/** Reads (no revalidation). */
export async function getTaskAction(taskId: unknown) {
  // Validated here (a uuid string) before reaching the service; invalid
  // input is a VALIDATION result. The service validates it again.
  return runAction((a) => getTask(a, parseInput(taskIdSchema, taskId)));
}
export async function listTasksAction(input: unknown) {
  return runAction((a) => listTasks(a, input));
}

// ---------------------------------------------------------------- assignees

export async function assignTaskAction(input: unknown) {
  return run((a) => assignTask(a, input));
}
export async function unassignTaskAction(input: unknown) {
  return run((a) => unassignTask(a, input));
}
export async function taskAssigneeOptionsAction(taskId: unknown) {
  return runAction((a) =>
    taskAssigneeOptions(a, parseInput(taskIdSchema, taskId)),
  );
}

// ---------------------------------------------------------------- lifecycle (T8)

export async function changeTaskStatusAction(input: unknown) {
  return run((a) => changeTaskStatus(a, input));
}
export async function taskStatusHistoryAction(taskId: unknown) {
  return runAction((a) =>
    taskStatusHistory(a, parseInput(taskIdSchema, taskId)),
  );
}
export async function getTaskBoardAction(input: unknown) {
  return runAction((a) => getTaskBoard(a, input));
}

// ---------------------------------------------------------------- dependencies (T9)

export async function addDependencyAction(input: unknown) {
  return run((a) => addDependency(a, input));
}
export async function removeDependencyAction(input: unknown) {
  return run((a) => removeDependency(a, input));
}
export async function taskDependenciesAction(taskId: unknown) {
  return runAction((a) =>
    taskDependencies(a, parseInput(taskIdSchema, taskId)),
  );
}
export async function dependencyOptionsAction(input: unknown) {
  return runAction((a) => dependencyOptions(a, input));
}

// ---------------------------------------------------------------- activity (T10)

export async function taskActivityAction(input: unknown) {
  return runAction((a) => listTaskActivity(a, input));
}
export async function milestoneActivityAction(input: unknown) {
  return runAction((a) => listMilestoneActivity(a, input));
}

// ---------------------------------------------------------------- comments (T13)

export async function addCommentAction(input: unknown) {
  return run((a) => addComment(a, input));
}
export async function editCommentAction(input: unknown) {
  return run((a) => editComment(a, input));
}
export async function removeCommentAction(input: unknown) {
  return run((a) => removeComment(a, input));
}
export async function taskCommentsAction(taskId: unknown) {
  return runAction((a) =>
    listTaskComments(a, parseInput(taskIdSchema, taskId)),
  );
}

// ---------------------------------------------------------------- bulk (T14)

export async function bulkChangeStatusAction(input: unknown) {
  return run((a) => bulkChangeStatus(a, input));
}
export async function bulkChangePriorityAction(input: unknown) {
  return run((a) => bulkChangePriority(a, input));
}
export async function bulkAssignAction(input: unknown) {
  return run((a) => bulkAssign(a, input));
}
export async function bulkChangeMilestoneAction(input: unknown) {
  return run((a) => bulkChangeMilestone(a, input));
}

// ---------------------------------------------------------------- options (T11)

export async function taskFormOptionsAction(input: {
  projectId: unknown;
  taskId?: unknown;
}) {
  return runAction((a) =>
    taskFormOptions(a, {
      projectId: String(input?.projectId ?? ""),
      ...(input?.taskId ? { taskId: String(input.taskId) } : {}),
    }),
  );
}
