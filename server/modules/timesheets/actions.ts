"use server";

// Server Actions for time entries, planned hours, billing defaults and
// time reports. Thin adapters: every rule lives in the services, which
// authorise the actor and the record scope themselves. Direct calls with
// forged ids or fields get the same checks.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import {
  listBillingDefaultActivity,
  listEntryActivity,
  listPlannedActivity,
} from "./activity-service";
import {
  getBillingDefault,
  getPlannedHours,
  setBillingDefault,
  setPlannedHours,
} from "./budget-service";
import {
  createEntry,
  entryWarnings,
  getEntry,
  listEntries,
  moveEntry,
  updateEntry,
  voidEntry,
} from "./entry-service";
import {
  searchTimeClients,
  searchTimeEmployees,
  searchTimeProjects,
  searchTimeTasks,
  timeEntryFormContext,
} from "./options-service";
import {
  employeeTimeSummary,
  myDailyTime,
  myWeeklyTime,
  projectTimeSummary,
  taskTimeSummary,
  teamTimeSummary,
} from "./report-service";

function refresh() {
  revalidatePath("/timesheets", "layout");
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

// ---------------------------------------------------------------- entries

export async function createTimeEntryAction(input: unknown) {
  return run((a) => createEntry(a, input));
}
export async function updateTimeEntryAction(input: unknown) {
  return run((a) => updateEntry(a, input));
}
export async function voidTimeEntryAction(input: unknown) {
  return run((a) => voidEntry(a, input));
}
export async function moveTimeEntryAction(input: unknown) {
  return run((a) => moveEntry(a, input));
}
export async function getTimeEntryAction(entryId: unknown) {
  return runAction((a) => getEntry(a, entryId));
}
export async function listTimeEntriesAction(input: unknown) {
  return runAction((a) => listEntries(a, input));
}
export async function timeEntryWarningsAction(input: unknown) {
  return runAction((a) => entryWarnings(a, input));
}
export async function timeEntryFormContextAction(input: unknown) {
  return runAction((a) => timeEntryFormContext(a, input));
}

// ---------------------------------------------------------------- pickers (read only, no refresh)

export async function searchTimeProjectsAction(input: unknown) {
  return runAction((a) => searchTimeProjects(a, input));
}
export async function searchTimeTasksAction(input: unknown) {
  return runAction((a) => searchTimeTasks(a, input));
}
export async function searchTimeEmployeesAction(input: unknown) {
  return runAction((a) => searchTimeEmployees(a, input));
}
export async function searchTimeClientsAction(input: unknown) {
  return runAction((a) => searchTimeClients(a, input));
}

// ---------------------------------------------------------------- planned hours and billing default

export async function getPlannedHoursAction(input: unknown) {
  return runAction((a) => getPlannedHours(a, input));
}
export async function setPlannedHoursAction(input: unknown) {
  return run((a) => setPlannedHours(a, input));
}
export async function getBillingDefaultAction(projectId: unknown) {
  return runAction((a) => getBillingDefault(a, projectId));
}
export async function setBillingDefaultAction(input: unknown) {
  return run((a) => setBillingDefault(a, input));
}

// ---------------------------------------------------------------- reports and activity

export async function myDailyTimeAction(input: unknown) {
  return runAction((a) => myDailyTime(a, input));
}
export async function myWeeklyTimeAction(input: unknown) {
  return runAction((a) => myWeeklyTime(a, input));
}
export async function employeeTimeSummaryAction(input: unknown) {
  return runAction((a) => employeeTimeSummary(a, input));
}
export async function teamTimeSummaryAction(input: unknown) {
  return runAction((a) => teamTimeSummary(a, input));
}
export async function projectTimeSummaryAction(input: unknown) {
  return runAction((a) => projectTimeSummary(a, input));
}
export async function taskTimeSummaryAction(input: unknown) {
  return runAction((a) => taskTimeSummary(a, input));
}
export async function timeEntryActivityAction(input: unknown) {
  return runAction((a) => listEntryActivity(a, input));
}
export async function plannedHoursActivityAction(input: unknown) {
  return runAction((a) => listPlannedActivity(a, input));
}
export async function billingDefaultActivityAction(input: unknown) {
  return runAction((a) => listBillingDefaultActivity(a, input));
}
