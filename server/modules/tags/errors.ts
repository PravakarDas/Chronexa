// Translation of the migration 0015 guard messages and tag constraints into
// friendly AppErrors. No message contains a name, an id, an email, a count
// or an amount, so a refusal reveals nothing the actor cannot see. One
// disclosure is unavoidable: the company-wide refusal tells that some tagged
// record exists for the customer and application, never where
// (docs/SECURITY.md "Tag data").
import "server-only";
import { AppError, conflict, forbidden } from "@/server/core/authz/errors";
import { rethrowProjectError } from "../projects/repository";
import { taskGuardError } from "../tasks/errors";
import { TAG_DB_MESSAGES as M } from "./constants";

export const STALE_MESSAGE =
  "This record was changed by someone else. Reload and try again.";
export const ARCHIVED_CLIENT_MESSAGE =
  "This project's client is archived, so its tags are read-only. Restore the client first.";
export const ARCHIVED_PROJECT_MESSAGE =
  "This project is archived, so its tags are read-only. Restore the project first.";
export const ALREADY_TAGGED_MESSAGE =
  "This customer is already tagged for this application. Use “Tagged before” instead.";
export const ALREADY_PENDING_MESSAGE =
  "This project already has a pending tag for this customer and application.";
export const REVIEW_DEVELOPERS_MESSAGE =
  "The selected developers must be reviewed first: at least one is needed, and each must be an active project owner or team member.";
const CONCURRENT =
  "Another change happened at the same time. Reload and try again.";
const COMMISSION_IMMUTABLE =
  "Recorded commissions cannot be changed. Record a correction instead.";

export const TAG_GUARD_MESSAGES: Readonly<Record<string, string>> = {
  [M.noDelete]: "Tags and commissions are never deleted.",
  [M.noTruncate]: "Tags and commissions are never deleted.",
  [M.isolation]: CONCURRENT,
  [M.archivedClient]: ARCHIVED_CLIENT_MESSAGE,
  [M.archivedProject]: ARCHIVED_PROJECT_MESSAGE,
  [M.version]: STALE_MESSAGE,
  [M.identity]: "The project of a tag cannot change.",
  [M.startPending]: "A new tag starts as pending.",
  [M.frozen]:
    "The customer, application and request date can only be changed while the tag is pending.",
  [M.transition]: "This status change is not allowed.",
  [M.statusDetails]:
    "The status date and reason can only be changed with the status.",
  [M.reasonRequired]: "Enter a reason for this status change.",
  [M.futureDate]: "A tag cannot be dated in the future.",
  [M.disassociationDate]:
    "The disassociation date cannot be before the tagged date.",
  [M.history]: "The status history cannot be changed.",
  [M.developersFrozen]:
    "The developers can only be changed while the tag is pending, or by a correction.",
  [M.ruleImmutable]:
    "A commission rate cannot be changed. Void it and add the correct one.",
  [M.commissionImmutable]: COMMISSION_IMMUTABLE,
  [M.commissionInvalid]: CONCURRENT,
  [M.reversalInvalid]: CONCURRENT,
  [M.notEligible]: REVIEW_DEVELOPERS_MESSAGE,
  [M.split]: CONCURRENT,
  [M.mirror]: CONCURRENT,
  [M.consistency]: CONCURRENT,
};

const CONSTRAINT_MESSAGES: Readonly<Record<string, string>> = {
  tag_customer_tagged_uq: ALREADY_TAGGED_MESSAGE,
  tag_project_pending_uq: ALREADY_PENDING_MESSAGE,
  tag_commission_rule_active_uq:
    "A rate already starts on that date. Correct it instead.",
  tag_commission_reverses_uq: CONCURRENT,
  tag_commission_replaces_uq: CONCURRENT,
  tag_developer_pk: CONCURRENT,
  tag_dates_ck: "The date cannot be before the request date.",
  tag_reason_ck: "Enter a reason for this status change.",
  tag_task_fk: "Choose a task of the project.",
  tag_zoho_application_fk: "Choose a valid Zoho application.",
};

type PgErrorFields = { code?: string; constraint?: string; message?: string };

function pgFields(e: unknown): PgErrorFields {
  const c = (e as { cause?: PgErrorFields })?.cause;
  const d = e as PgErrorFields;
  const pg = c?.code ? c : d;
  return { code: pg?.code, constraint: pg?.constraint, message: pg?.message };
}

export function isUniqueViolation(e: unknown): boolean {
  return pgFields(e).code === "23505";
}

/** The friendly AppError for a tag message or constraint, or null. */
export function tagGuardError(e: unknown): AppError | null {
  if (e instanceof AppError) return e;
  const { code, constraint, message } = pgFields(e);
  if (message !== undefined && Object.hasOwn(TAG_GUARD_MESSAGES, message)) {
    const text = TAG_GUARD_MESSAGES[message];
    return code === "42501" ? forbidden(text) : conflict(text);
  }
  if (
    constraint !== undefined &&
    Object.hasOwn(CONSTRAINT_MESSAGES, constraint)
  ) {
    return conflict(CONSTRAINT_MESSAGES[constraint]);
  }
  return null;
}

/**
 * Translates any error of a tags transaction: tag messages first, then task
 * and project messages (which the locks may raise), then the generic
 * translation (deadlocks become a retryable conflict; no database details).
 */
export function rethrowTagError(e: unknown): never {
  const err = tagGuardError(e) ?? taskGuardError(e);
  if (err) throw err;
  rethrowProjectError(e);
}
