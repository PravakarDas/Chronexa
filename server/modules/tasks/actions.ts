"use server";

// Server Actions for tasks, milestones and task statuses. Thin adapters:
// every rule lives in the services, which authorise the actor and the
// record scope themselves. Direct calls with forged ids or fields get the
// same checks.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import { parseInput } from "@/server/core/service-utils";
import { assignTask, unassignTask } from "./assignment-service";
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
import { createTask, getTask, listTasks, updateTask } from "./task-service";
import { taskIdSchema } from "./validation";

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
