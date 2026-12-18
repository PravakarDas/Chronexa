// Translation of the migration 0013 guard messages and timesheet
// constraints into friendly AppErrors. Messages never contain record
// values (no minutes, names or ids), so a refusal reveals nothing the
// actor cannot see. A test raises the messages against the database and
// checks that every key below is raised by the migration.
import "server-only";
import { AppError, conflict, forbidden } from "@/server/core/authz/errors";
import { rethrowProjectError } from "../projects/repository";
import { taskGuardError } from "../tasks/errors";
import { TIME_DB_MESSAGES as M } from "./constants";

/** Database message → message shown to the user. */
export const TIME_GUARD_MESSAGES: Readonly<Record<string, string>> = {
  [M.noDelete]: "Time records are never deleted. Void the entry instead.",
  [M.noTruncate]: "Time records are never deleted.",
  [M.isolation]: "Another change happened at the same time. Please try again.",
  [M.archivedClient]:
    "This project's client is archived, so its time records are read-only. Restore the client first.",
  [M.archivedProject]:
    "This project is archived, so its time records are read-only. Restore the project first.",
  [M.identity]:
    "The employee and project of a time entry cannot change. Move the entry instead.",
  [M.version]:
    "This time entry was changed by someone else. Reload and try again.",
  [M.voided]: "This time entry is voided and cannot be changed.",
  [M.voidOnly]: "Voiding a time entry cannot change anything else.",
  [M.inactiveEmployee]: "Time can only be recorded for an active employee.",
  [M.notEligible]:
    "This employee is not eligible to record time in this project on that date.",
  [M.futureDate]: "Time cannot be recorded for a future date.",
  [M.sessionImmutable]: "Work sessions cannot be changed directly.",
  [M.sessionVoided]: "This time entry is voided and cannot be changed.",
  [M.sessionDate]: "Every work session must start on the entry's work date.",
  [M.sessionFuture]: "A work session cannot end in the future.",
  [M.sessionOverlap]: "Work sessions of one entry cannot overlap.",
  [M.sessionSum]:
    "The session total does not match the sessions. Reload and try again.",
  [M.sessionMode]:
    "The sessions do not match the entry mode. Reload and try again.",
  [M.sessionWithEntry]:
    "Work sessions can only be changed through their time entry.",
  [M.replacement]: "This move is not valid. Reload and try again.",
};

/** Constraint → message (no values in any message). */
const CONSTRAINT_MESSAGES: Readonly<Record<string, string>> = {
  time_entry_duration_range_ck: "An entry must last from 1 minute to 24 hours.",
  time_entry_entered_range_ck: "An entry must last from 1 minute to 24 hours.",
  time_entry_sessions_range_ck:
    "The sessions of one entry must total from 1 minute to 24 hours.",
  time_entry_override_range_ck:
    "An override must be from 1 minute to 24 hours.",
  time_entry_mode_ck: "The entry's values do not match its mode.",
  time_entry_duration_ck: "The entry's duration does not match its values.",
  time_entry_billable_ck:
    "Billable minutes must be between zero and the entry's duration.",
  time_entry_void_ck: "A void needs a reason.",
  time_entry_session_order_ck:
    "A work session must end after it starts and last at most 24 hours.",
  time_entry_session_whole_minutes_ck:
    "Work sessions start and end on whole minutes.",
  time_budget_values_ck: "Planned hours must be between 0 and 100,000 hours.",
  time_entry_task_fk: "Choose a task of the entry's project.",
  time_budget_task_fk: "Choose a task of the project.",
};

type PgErrorFields = { code?: string; constraint?: string; message?: string };

function pgFields(e: unknown): PgErrorFields {
  const c = (e as { cause?: PgErrorFields })?.cause;
  const d = e as PgErrorFields;
  const pg = c?.code ? c : d;
  return { code: pg?.code, constraint: pg?.constraint, message: pg?.message };
}

/** True when `e` is the unique violation of the idempotency key. */
export function isRequestIdConflict(e: unknown): boolean {
  const { code, constraint } = pgFields(e);
  return code === "23505" && constraint === "time_entry_request_uq";
}

/**
 * The friendly AppError for a timesheet guard message or constraint, or
 * null when the error is something else.
 */
export function timeGuardError(e: unknown): AppError | null {
  if (e instanceof AppError) return e;
  const { code, constraint, message } = pgFields(e);
  if (message !== undefined && Object.hasOwn(TIME_GUARD_MESSAGES, message)) {
    const text = TIME_GUARD_MESSAGES[message];
    return code === "42501" ? forbidden(text) : conflict(text);
  }
  if (
    constraint !== undefined &&
    Object.hasOwn(CONSTRAINT_MESSAGES, constraint)
  ) {
    return conflict(CONSTRAINT_MESSAGES[constraint]);
  }
  if (code === "23505") {
    switch (constraint) {
      case "time_budget_project_uq":
      case "time_budget_task_uq":
      case "project_time_setting_pkey":
      case "time_entry_replaced_by_uq":
        return conflict(
          "Another change happened at the same time. Reload and try again.",
        );
    }
  }
  return null;
}

/**
 * Translates any error of a timesheet transaction: AppErrors pass through,
 * timesheet messages first, then task and project messages (which the
 * locks may raise), then the generic translation (no database details).
 */
export function rethrowTimeError(e: unknown): never {
  const err = timeGuardError(e);
  if (err) throw err;
  const taskErr = taskGuardError(e);
  if (taskErr) throw taskErr;
  rethrowProjectError(e);
}
