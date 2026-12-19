// Display labels of Tags, shared by Server and Client Components.
import { formatAmount } from "@/lib/currency";
import type { TagWarning } from "@/server/modules/tags/constants";
import type {
  TagCommissionCause,
  TagStatus,
} from "@/server/modules/tags/schema";

export const WARNING_LABELS: Readonly<Record<TagWarning, string>> = {
  same_customer:
    "A tag for this customer and application already exists among the tags you can see.",
  same_client:
    "This client already has a tag for this application, with another customer email.",
};

/** The status change as an action, and what it does. */
export const TRANSITIONS: Readonly<
  Record<TagStatus, { action: string; dateLabel: string; description: string }>
> = {
  tagged: {
    action: "Mark as tagged",
    dateLabel: "Tagged date",
    description:
      "Records the commission of the selected developers, at the rate in force on the tagged date.",
  },
  tagged_before: {
    action: "Tagged before",
    dateLabel: "Date",
    description:
      "The customer was already tagged for this application. No commission is recorded.",
  },
  rejected: {
    action: "Reject",
    dateLabel: "Rejected date",
    description: "The tag was refused. No commission is recorded.",
  },
  disassociated: {
    action: "Disassociate",
    dateLabel: "Disassociation date",
    description:
      "Reverses the whole commission on the disassociation date. This is final: tagging the customer again needs a new tag.",
  },
  pending: {
    action: "Reopen",
    dateLabel: "",
    description: "The tag is pending again, as of today.",
  },
};

/** Leaving Tagged for Pending undoes a mistake. */
export const UNDO = {
  action: "Undo tagging",
  description:
    "For a tagging recorded by mistake. The whole commission is reversed on its original date, so an earlier month's figures can change.",
};

/** What one ledger row is, for managers and for the developer. */
export function entryLabel(
  cause: TagCommissionCause,
  kind: "commission" | "reversal",
): string {
  switch (cause) {
    case "tagged":
      return "Commission";
    case "corrected":
      return kind === "reversal"
        ? "Correction: earlier amount reversed"
        : "Correction: new amount";
    case "undone":
      return "Reversal: tagging undone";
    case "disassociated":
      return "Reversal: disassociated";
  }
}

/** Never shows a missing rate as zero, nor a zero rate as missing. */
export function rateText(amount: string | null, global: boolean): string {
  if (amount === null) {
    return global
      ? "Retired: no default rate"
      : "Retired: uses the global default";
  }
  const text = formatAmount(amount, "USD");
  return Number(amount) === 0 ? `${text} (no commission)` : text;
}

/**
 * The id of the commission in force: the one no row reverses. null when
 * every commission was reversed, or the ledger is not readable.
 */
export function inForceId(
  ledger:
    | readonly { id?: string; kind?: string; reversesId?: string | null }[]
    | null,
): string | null {
  const reversed = new Set(ledger?.map((c) => c.reversesId));
  return (
    ledger?.find((c) => c.kind === "commission" && !reversed.has(c.id))?.id ??
    null
  );
}
