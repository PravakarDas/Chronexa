// Display labels shared by Server and Client Components.

/** "PRJ-0012 · Website redesign" */
export const refLabel = (r: { code: string; name: string }) =>
  `${r.code} · ${r.name}`;

export const RESTRICTED_PROJECT = "Restricted project";
export const RESTRICTED_TASK = "Restricted task";

/** Stands for a task the viewer cannot see in the edit form (never sent). */
export const RESTRICTED_TASK_ID = "restricted-task";
