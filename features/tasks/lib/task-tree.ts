// Pure helpers for the Tasks UI (no React, no server imports): safe for
// client components and unit tests.

export interface TreeInput {
  id: string;
  parentTaskId: string | null;
}

export type TreeNode<T extends TreeInput> = T & {
  depth: number;
  children: TreeNode<T>[];
};

/**
 * Builds the task tree from a flat list, keeping the list's order among
 * siblings. A task whose parent is not in the list (hidden from the viewer,
 * or filtered out) becomes a root, so nothing visible is ever lost.
 */
export function buildTaskTree<T extends TreeInput>(
  rows: readonly T[],
): TreeNode<T>[] {
  const nodes = new Map<string, TreeNode<T>>();
  for (const r of rows) nodes.set(r.id, { ...r, depth: 0, children: [] });
  const roots: TreeNode<T>[] = [];
  for (const r of rows) {
    const node = nodes.get(r.id)!;
    const parent = r.parentTaskId ? nodes.get(r.parentTaskId) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  // Depths from the roots; guards against a (corrupt) cycle.
  const seen = new Set<string>();
  const walk = (n: TreeNode<T>, depth: number) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    n.depth = depth;
    for (const c of n.children) walk(c, depth + 1);
  };
  for (const r of roots) walk(r, 0);
  return roots;
}

/** Depth-first order of a tree, for an indented list. */
export function flattenTree<T extends TreeInput>(
  roots: readonly TreeNode<T>[],
): TreeNode<T>[] {
  const out: TreeNode<T>[] = [];
  const seen = new Set<string>();
  const visit = (n: TreeNode<T>) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    out.push(n);
    n.children.forEach(visit);
  };
  roots.forEach(visit);
  return out;
}

/** Whether a status category counts as open (open or on hold). */
export function isOpenStatus(category: string): boolean {
  return category === "open" || category === "on_hold";
}

/** Toggles one id in a selection, never beyond `limit` ids. */
export function toggleSelection(
  selected: ReadonlySet<string>,
  id: string,
  limit: number,
): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else if (next.size < limit) next.add(id);
  return next;
}

/** Selects every id on the page (up to `limit`), or clears them when all are selected. */
export function togglePage(
  selected: ReadonlySet<string>,
  pageIds: readonly string[],
  limit: number,
): Set<string> {
  const all = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  const next = new Set(selected);
  if (all) {
    for (const id of pageIds) next.delete(id);
    return next;
  }
  for (const id of pageIds) {
    if (next.size >= limit) break;
    next.add(id);
  }
  return next;
}

/** Plural helper: "1 task", "3 tasks". */
export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

/**
 * Minutes left to edit a comment posted at `createdAt` (ISO), given the
 * window and the current time; 0 when the window has passed.
 */
export function editMinutesLeft(
  createdAt: string,
  now: Date,
  windowMinutes: number,
): number {
  const left =
    windowMinutes * 60_000 - (now.getTime() - new Date(createdAt).getTime());
  return left > 0 ? Math.ceil(left / 60_000) : 0;
}

/** Reads a positive page number from a search param (1 when invalid). */
export function pageParam(v: string | undefined): number {
  const n = Number.parseInt(v ?? "1", 10);
  return Number.isFinite(n) ? Math.min(10_000, Math.max(1, n)) : 1;
}

/** The date rule shown before sending (the server checks it again). */
export function dateProblem(startDate: string, dueDate: string): string | null {
  return startDate && dueDate && dueDate < startDate
    ? "The due date cannot be before the start date."
    : null;
}
