"use server";

// Server Actions for projects. Thin adapters: every rule lives in the
// services, which authorise the actor and the project's scope themselves.
// Direct calls with forged ids or fields get the same checks.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import { listProjectActivity } from "./activity-service";
import { addAssignment, removeAssignment } from "./assignment-service";
import { duplicateProject } from "./duplicate-service";
import {
  archiveProject,
  changeProjectStatus,
  restoreProject,
  setCompletionDate,
} from "./lifecycle-service";
import { addLink, removeLink, updateLink } from "./link-service";
import { setProjectPricing } from "./pricing-service";
import { createProject, getKanban, updateProject } from "./project-service";
import {
  activateStatus,
  createStatus,
  deactivateStatus,
  reorderStatuses,
  setDefaultStatus,
  updateStatus,
} from "./status-service";
import { setProjectVisibility } from "./visibility-service";

function refresh() {
  revalidatePath("/projects", "layout");
  revalidatePath("/clients", "layout");
  // Team removals and owner changes may move tasks (C3).
  revalidatePath("/tasks", "layout");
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

export async function createProjectAction(input: unknown) {
  return run((a) => createProject(a, input));
}
export async function updateProjectAction(input: unknown) {
  return run((a) => updateProject(a, input));
}
export async function setProjectVisibilityAction(input: unknown) {
  return run((a) => setProjectVisibility(a, input));
}
export async function changeProjectStatusAction(input: unknown) {
  return run((a) => changeProjectStatus(a, input));
}
export async function setCompletionDateAction(input: unknown) {
  return run((a) => setCompletionDate(a, input));
}
export async function archiveProjectAction(input: unknown) {
  return run((a) => archiveProject(a, input));
}
export async function restoreProjectAction(input: unknown) {
  return run((a) => restoreProject(a, input));
}
export async function addAssignmentAction(input: unknown) {
  return run((a) => addAssignment(a, input));
}
export async function removeAssignmentAction(input: unknown) {
  return run((a) => removeAssignment(a, input));
}
export async function setProjectPricingAction(input: unknown) {
  return run((a) => setProjectPricing(a, input));
}
export async function addLinkAction(input: unknown) {
  return run((a) => addLink(a, input));
}
export async function updateLinkAction(input: unknown) {
  return run((a) => updateLink(a, input));
}
export async function removeLinkAction(input: unknown) {
  return run((a) => removeLink(a, input));
}
export async function duplicateProjectAction(input: unknown) {
  return run((a) => duplicateProject(a, input));
}

// Reads used by client components (Kanban refresh after a move, activity
// paging). Same services and checks as the pages.
export async function getKanbanAction(input: unknown) {
  return runAction((a) => getKanban(a, input));
}
export async function listProjectActivityAction(input: unknown) {
  return runAction((a) => listProjectActivity(a, input));
}

// Status administration.
export async function createStatusAction(input: unknown) {
  return run((a) => createStatus(a, input));
}
export async function updateStatusAction(input: unknown) {
  return run((a) => updateStatus(a, input));
}
export async function activateStatusAction(input: unknown) {
  return run((a) => activateStatus(a, input));
}
export async function deactivateStatusAction(input: unknown) {
  return run((a) => deactivateStatus(a, input));
}
export async function setDefaultStatusAction(input: unknown) {
  return run((a) => setDefaultStatus(a, input));
}
export async function reorderStatusesAction(input: unknown) {
  return run((a) => reorderStatuses(a, input));
}
