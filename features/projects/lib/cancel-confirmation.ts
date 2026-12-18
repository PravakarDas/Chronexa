// The confirmation shown before cancelling a project that still has
// unfinished tasks or milestones, shared by the project page and the
// project Kanban board. The server decides what may be shown: exact counts
// only for users who can see every unfinished record, otherwise a generic
// text. Either way the browser sends back only the opaque confirmation
// token from the server's answer; it never needs (or learns) hidden counts.

export const GENERIC_CANCEL_TEXT =
  "This project contains unfinished work. Cancelling the project will also cancel its unfinished tasks and milestones. Do you want to continue?";

export interface CancelConfirmation {
  /** The server's opaque token, sent back as cancellationConfirmation. */
  token: string;
  /** Exact counts, present only when the server disclosed them. */
  counts: { openTasks: number; openMilestones: number } | null;
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

/**
 * Reads a refused cancellation's details. Null when no confirmation is
 * asked for (or the answer carries no token).
 */
export function cancelConfirmationOf(
  details: Record<string, unknown> | undefined,
): CancelConfirmation | null {
  if (!details?.needsConfirmation) return null;
  const token =
    typeof details.confirmationToken === "string"
      ? details.confirmationToken
      : null;
  if (!token) return null;
  const openTasks = count(details.openTasks);
  const openMilestones = count(details.openMilestones);
  return {
    token,
    counts:
      openTasks !== null && openMilestones !== null
        ? { openTasks, openMilestones }
        : null,
  };
}

function plural(n: number, word: string): string {
  return `${n} ${n === 1 ? word : `${word}s`}`;
}

/** The dialog's explanation. */
export function cancelConfirmationText(
  c: CancelConfirmation,
  projectName: string,
): string {
  const tail =
    "Completed and cancelled tasks and milestones are not changed, and reopening the project later does not reopen them. If you go back, nothing is changed.";
  if (!c.counts) return `${GENERIC_CANCEL_TEXT} ${tail}`;
  return `${projectName} still has ${plural(c.counts.openTasks, "open or on-hold task")} and ${plural(
    c.counts.openMilestones,
    "open milestone",
  )}. Cancelling the project also cancels them, in the same step. ${tail}`;
}

/** What the confirming request adds. */
export function cancelConfirmationInput(c: CancelConfirmation): {
  cancellationConfirmation: string;
} {
  return { cancellationConfirmation: c.token };
}
