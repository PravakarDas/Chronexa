// Plain module (no "use client"): used by the task detail Server Component.
// A function exported from a "use client" module is only a client reference
// on the server; calling it there fails the whole render (HTTP 500).

/** Why the task cannot be changed at all, or null. */
export function taskReadOnlyReason(t: {
  project: { archived: boolean; closed: boolean };
}): string | null {
  if (t.project.archived)
    return "This project is archived, so its tasks are read-only. Restore the project first.";
  if (t.project.closed)
    return "This project is completed or cancelled, so its tasks are read-only. Reopen the project first.";
  return null;
}
