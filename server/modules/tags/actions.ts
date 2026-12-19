"use server";

// Server Actions for Tags. Thin adapters: every rule lives in the services,
// which authorise the actor, the record scope and the field groups
// themselves. Direct calls with forged ids or fields get the same checks.
// Disabled module → every action is refused by the registry. Pages read
// through the services directly, so there is no action for lists, details,
// reports or own commissions.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import {
  eligibleDevelopers,
  searchTagClients,
  searchTagDevelopers,
  searchTagProjects,
  searchTagTasks,
} from "./options-service";
import { addRate, correctRate, rateOnDate } from "./rule-service";
import { changeTagStatus, correctCommission } from "./status-service";
import { createTag, updateTag } from "./tag-service";

function refresh() {
  revalidatePath("/tags", "layout");
  revalidatePath("/projects", "layout");
  revalidatePath("/tasks", "layout");
  revalidatePath("/dashboard");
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

// ---------------------------------------------------------------- tags

export async function createTagAction(input: unknown) {
  return run((a) => createTag(a, input));
}
export async function updateTagAction(input: unknown) {
  return run((a) => updateTag(a, input));
}
export async function changeTagStatusAction(input: unknown) {
  return run((a) => changeTagStatus(a, input));
}
export async function correctCommissionAction(input: unknown) {
  return run((a) => correctCommission(a, input));
}

// ---------------------------------------------------------------- rates

export async function addRateAction(input: unknown) {
  return run((a) => addRate(a, input));
}
export async function correctRateAction(input: unknown) {
  return run((a) => correctRate(a, input));
}
export async function rateOnDateAction(input: unknown) {
  return runAction((a) => rateOnDate(a, input));
}

// ---------------------------------------------------------------- pickers (read only, no refresh)

export async function searchTagProjectsAction(input: unknown) {
  return runAction((a) => searchTagProjects(a, input));
}
export async function searchTagTasksAction(input: unknown) {
  return runAction((a) => searchTagTasks(a, input));
}
export async function searchTagClientsAction(input: unknown) {
  return runAction((a) => searchTagClients(a, input));
}
export async function searchTagDevelopersAction(input: unknown) {
  return runAction((a) => searchTagDevelopers(a, input));
}
export async function eligibleDevelopersAction(input: unknown) {
  return runAction((a) => eligibleDevelopers(a, input));
}
