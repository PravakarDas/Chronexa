// Progress display (D10, C4). Pure: safe to import from client components.
// Progress is calculated on read from leaf tasks only (a task without
// subtasks), so a parent and its subtasks are never counted twice. Cancelled
// tasks are excluded from the total and counted separately. Never "0%" for
// an empty or fully cancelled set.

export interface LeafCounts {
  /** Every leaf task, cancelled included. */
  leaves: number;
  completed: number;
  cancelled: number;
}

export type Progress =
  | { state: "empty" }
  | { state: "all_cancelled"; cancelled: number }
  | {
      state: "progress";
      done: number;
      /** Leaf tasks that are not cancelled. */
      total: number;
      cancelled: number;
      /** Whole percent, rounded down (100 only when everything is done). */
      percent: number;
    };

export function progressOf(c: LeafCounts): Progress {
  if (c.leaves <= 0) return { state: "empty" };
  const total = c.leaves - c.cancelled;
  if (total <= 0) return { state: "all_cancelled", cancelled: c.cancelled };
  const done = Math.min(c.completed, total);
  return {
    state: "progress",
    done,
    total,
    cancelled: c.cancelled,
    percent: Math.floor((done * 100) / total),
  };
}

/** The text shown for a progress value (C4 wording). */
export function progressLabel(p: Progress): string {
  switch (p.state) {
    case "empty":
      return "No tasks yet";
    case "all_cancelled":
      return "All tasks cancelled";
    case "progress": {
      const main = `${p.done} of ${p.total} done (${p.percent}%)`;
      return p.cancelled > 0 ? `${main} · ${p.cancelled} cancelled` : main;
    }
  }
}
