// Tags constants. Pure data: safe to import from client components.
import type { TagStatus } from "./schema";

export const NOTES_MAX = 2000;
export const REASON_MAX = 500;
/** Most developers on one tag. */
export const DEVELOPERS_MAX = 50;
export const TAG_PAGE_SIZE = 50;
export const TAG_ACTIVITY_PAGE_SIZE = 25;

/**
 * Allowed status changes. Only Tagged earns a commission, and every move out
 * of Tagged reverses it. Tagged → Pending undoes a mistake (needs the
 * correction permission). Disassociated is final: a re-tag is a new record.
 */
export const TAG_TRANSITIONS: Readonly<
  Record<TagStatus, readonly TagStatus[]>
> = {
  pending: ["tagged", "tagged_before", "rejected"],
  tagged: ["disassociated", "pending"],
  tagged_before: ["pending"],
  rejected: ["pending"],
  disassociated: [],
};

export const TAG_STATUS_LABELS: Readonly<Record<TagStatus, string>> = {
  pending: "Pending",
  tagged: "Tagged",
  tagged_before: "Tagged before",
  rejected: "Rejected",
  disassociated: "Disassociated",
};

/** Warnings about records the user can see; confirmed, never blocking. */
export const TAG_WARNINGS = {
  /** Another tag with the same customer email and application. */
  sameCustomer: "same_customer",
  /** Same client and application, under another customer email. */
  sameClient: "same_client",
} as const;
export type TagWarning = (typeof TAG_WARNINGS)[keyof typeof TAG_WARNINGS];

/**
 * Exact messages raised by the migration 0015 guards. errors.ts translates
 * them; a test checks that the migration raises every one.
 */
export const TAG_DB_MESSAGES = {
  noDelete: "Tag and commission records cannot be deleted",
  noTruncate: "Tag and commission records cannot be truncated",
  isolation: "Tag records can only be changed in a READ COMMITTED transaction",
  archivedClient: "Tags of an archived client are read-only",
  archivedProject: "Tags of an archived project are read-only",
  version: "A tag record's version must increase by exactly one",
  identity: "The project and creation details of a tag never change",
  startPending: "A new tag must start as pending",
  frozen:
    "The customer, application and request date change only while a tag is pending",
  transition: "This tag status change is not allowed",
  statusDetails: "A tag's status date and reason change only with its status",
  reasonRequired: "This tag status change needs a reason",
  futureDate: "A tag cannot be dated in the future",
  disassociationDate: "A tag cannot be disassociated before it was tagged",
  history: "Tag status history cannot be changed or deleted",
  developersFrozen:
    "The developers of a tag change only while it is pending or corrected",
  ruleImmutable: "A commission rate cannot be changed, only voided",
  commissionImmutable: "Recorded commissions cannot be changed",
  commissionInvalid: "A commission does not match its tag or rate",
  reversalInvalid: "A reversal does not match its commission",
  notEligible:
    "Every developer of a commission must be an active project owner or team member",
  split: "Commission shares must be an equal split of the commission",
  mirror: "A reversal must mirror the shares of its commission",
  consistency:
    "A tag, its commission and its developers do not match at commit",
} as const;
